import {
  FUND_DETAIL_DAYS,
  HYPE_ASSISTANCE_FUND,
  HYPE_CANDLE_COINS,
  HYPE_CANDLES_FROM_MS,
  HYPE_NON_CIRCULATING_ADDRESS,
  HYPE_SYSTEM_ADDRESS,
  HYPE_TOKEN_ID,
  HYPE_TOKEN_INDEX,
  type HypeInput,
} from '../../constants/hype';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidHypeClient } from '../../clients/hyperliquid/hype/hype.client';
import { redisService } from '../../core/redis.service';
import { HypeFundDayRepository } from '../../repositories/prisma/hype-fund-day.repository';
import { RevenueService } from '../revenue/revenue.service';
import { isReserveYieldPayment, RY_ACTIVATION_MS, RY_INTEREST_ADDRESS } from '../revenue/reserve-yield.ledger';
import { readReserveLedger } from '../revenue/reserve-yield.source';
import { TokenHoldersService } from '../spot/tokenHolders.service';
import { addDays, dayOf, msOfDay } from './hype.days';
import { addTodayFills, fundDaysCopy, readFundFills, type FundTodayCopy } from './hype.fund';
import { readFreeFills } from './hype.fund-read';
import { foldIncome, readCloses, readDelegated, readFundBalances, readHolders, readHypeBalance, readLedger, readRanges, readSpot, readToken, readValidators, readVolumes, type Copy, type IncomeCopy } from './hype.inputs';

/** Where the spot poller keeps `[spotMeta, assetCtxs]` and the time of that read. */
const SPOT_RAW_KEY = 'spot:raw_data';
const SPOT_RAW_AT_KEY = 'spot:raw_data:updated_at';
/** Channels on which two pollers of other sections say when they renewed their list. */
const FEES_CHANNEL = 'fees:historical:updated';
const SPOT_AUCTIONS_CHANNEL = 'hypurrscan:auctions:updated';
const FUND_DAYS_TIMEOUT_MS = 5_000;
/** The running day is read again from a little before its last execution: nothing is missed, the trade ids drop the overlap. */
const TODAY_OVERLAP_MS = 30_000;

/** Reads one input: its data and the time of the reading, which is not always now. */
export type InputReader = (input: HypeInput, previous: Copy<unknown> | null) => Promise<Copy<unknown>>;

async function spotRaw(): Promise<{ raw: unknown; at: number }> {
  const [raw, at] = await Promise.all([redisService.get(SPOT_RAW_KEY), redisService.get(SPOT_RAW_AT_KEY)]);
  if (!raw || !Number.isFinite(Number(at ?? Number.NaN))) throw new Error('spot: the poller has no copy');
  return { raw: JSON.parse(raw), at: Number(at) };
}

/** Every spot pair whose base is HYPE, whatever its quote: a buy of the fund on any of them is a buy of HYPE. */
export async function hypeSpotCoins(): Promise<ReadonlySet<string>> {
  let meta: unknown;
  try {
    [meta] = (await spotRaw()).raw as [unknown];
  } catch {
    meta = await HyperliquidHypeClient.getInstance().spotMeta();
  }
  const universe = (meta as { universe?: { name: string; tokens: number[] }[] } | null)?.universe;
  const coins = new Set((universe ?? []).filter(({ tokens }) => tokens[0] === HYPE_TOKEN_INDEX).map(({ name }) => name));
  if (coins.size === 0) throw new Error('spotMeta: no HYPE pair');
  return coins;
}

/** Times announced by the two pollers since this process started. */
const announced = new Map<string, number>();
let listening = false;
export function listenToFeeds(): void {
  if (listening) return;
  listening = true;
  for (const channel of [FEES_CHANNEL, SPOT_AUCTIONS_CHANNEL]) {
    void redisService.subscribe(channel, (message) => {
      try {
        const { timestamp } = JSON.parse(message) as { timestamp?: unknown };
        if (typeof timestamp === 'number') announced.set(channel, timestamp);
      } catch {
        // A message that cannot be read says nothing of the time.
      }
    });
  }
}

async function readIncome(previous: IncomeCopy | null): Promise<IncomeCopy> {
  const feeds = await RevenueService.getInstance().readOriginFeeds();
  if (feeds.perpSpot) {
    const days = [...feeds.perpSpot.rows.keys()].sort();
    const last = days[days.length - 1];
    // Not announced yet: the end of the last day it closes is the latest time it certainly was read after.
    feeds.perpSpot.readAt = announced.get(FEES_CHANNEL) ?? (last ? msOfDay(addDays(last, 1)) : null);
  }
  if (feeds.hip1) feeds.hip1.readAt = announced.get(SPOT_AUCTIONS_CHANNEL) ?? null;
  return foldIncome(feeds, previous);
}

async function readToday(previous: FundTodayCopy | null, now: number): Promise<FundTodayCopy> {
  const day = dayOf(now);
  const start = msOfDay(day);
  const kept = previous?.day === day ? previous : null;
  const last = kept?.fills[kept.fills.length - 1]?.[0];
  const from = last === undefined ? start : Math.max(start, last - TODAY_OVERLAP_MS);
  const [coins, rows] = await Promise.all([hypeSpotCoins(), readFreeFills(HyperliquidHypeClient.getInstance(), from, now)]);
  return addTodayFills(kept, day, readFundFills(rows, coins));
}

/** Inputs read from Hyperliquid with this process's weight: a renewal waits when there is no room, the copy stays. */
const WEIGHED: ReadonlySet<HypeInput> = new Set<HypeInput>(['token', 'fund', 'system', 'validators', 'delegations', 'candles', 'fundToday']);

/** The upstream read of each input. A read that gives nothing usable throws, and the last copy is kept. */
export const readUpstream: InputReader = async (input, previous) => {
  if (previous && WEIGHED.has(input) && !hyperliquidHasRoom()) throw new Error('Hyperliquid weight has no room');
  const hl = HyperliquidHypeClient.getInstance();
  const now = Date.now();
  const at = <T>(data: T, readAt = now): Copy<T> => ({ readAt, data });
  switch (input) {
    case 'spot': {
      const { raw, at: readAt } = await spotRaw();
      return at(readSpot(raw), readAt);
    }
    case 'token':
      return at(readToken(await hl.tokenDetails(HYPE_TOKEN_ID)));
    case 'fund':
      return at(readFundBalances(await hl.spotBalances(HYPE_ASSISTANCE_FUND)));
    case 'system':
      return at(readHypeBalance(await hl.spotBalances(HYPE_SYSTEM_ADDRESS)));
    case 'validators':
      return at(readValidators(await hl.validatorSummaries()));
    case 'delegations': {
      const [address, fund] = await Promise.all([hl.delegatorSummary(HYPE_NON_CIRCULATING_ADDRESS), hl.delegatorSummary(HYPE_ASSISTANCE_FUND)]);
      return at({ nonCirculatingAddress: readDelegated(address), assistanceFund: readDelegated(fund) });
    }
    case 'candles': {
      const raw = await Promise.all(Object.values(HYPE_CANDLE_COINS).map((coin) => hl.dailyCandles(coin, HYPE_CANDLES_FROM_MS, now)));
      const [hype, btc, eth, sol] = raw.map(readCloses);
      return at({ hype, btc, eth, sol, hypeVolume: readVolumes(raw[0]), hypeRange: readRanges(raw[0]), btcRange: readRanges(raw[1]) });
    }
    case 'ledger':
      return at(readLedger(await readReserveLedger(RY_ACTIVATION_MS), RY_INTEREST_ADDRESS, isReserveYieldPayment));
    case 'income':
      return at(await readIncome((previous?.data as IncomeCopy | undefined) ?? null));
    case 'holders': {
      const page = await TokenHoldersService.getInstance().getHoldersPage('HYPE', 1, TokenHoldersService.MAX_ROWS);
      return at(readHolders(page), page.lastUpdate * 1000);
    }
    case 'fundDays': {
      const detailFrom = addDays(dayOf(now), -FUND_DETAIL_DAYS);
      return at(fundDaysCopy(await new HypeFundDayRepository().readDays(detailFrom, { timeoutMs: FUND_DAYS_TIMEOUT_MS }), now));
    }
    case 'fundToday':
      return at(await readToday((previous?.data as FundTodayCopy | undefined) ?? null, now));
    case 'launch':
      throw new Error('launch: kept by its own job, never read here');
  }
};
