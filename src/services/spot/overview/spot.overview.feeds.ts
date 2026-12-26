import {
  SPOT_AUCTION_FLOOR_HYPE,
  SPOT_AUCTION_SALES_WINDOW_MS,
  SPOT_DAY_MS,
  SPOT_FEES_WINDOW_S,
  SPOT_FEES_WINDOW_SLACK_S,
  SPOT_USDC_TOKEN_INDEX,
} from '../../../constants/spot';
import type { SpotDailyCopy, SpotDailyPair } from '../../../contracts/spot/copies';
import type { SpotAuction, SpotDays, SpotFees } from '../../../contracts/spot/overview';
import type { AuctionInfo, GasAuctionResponse } from '../../../types/auction.types';
import type { FeeData } from '../../../types/fees.types';
import { closestFeeEntry } from '../../fees/fees.window';
import { firstKeptDay, lastCompleteDay } from '../section/spot.daily';
import { isHypeBase, type SpotModel, type SpotPair } from '../section/spot.model';

/*
 * The figures of the Spot Overview made from the other copies: the daily candles, the fee series, the deploy auction
 * and its past sales. Pure.
 */

const MICRO_USD = 1_000_000;

/** Spot fees of the 24 hours before the last reading of the cumulative series; null when the series has no such window. */
export function spotFees(series: FeeData[]): SpotFees | null {
  const last = series.reduce<FeeData | null>((latest, entry) => (!latest || entry.time > latest.time ? entry : latest), null);
  if (!last) return null;
  const target = last.time - SPOT_FEES_WINDOW_S;
  const first = closestFeeEntry(series, target, last.time);
  if (!first || Math.abs(first.time - target) > SPOT_FEES_WINDOW_SLACK_S) return null;
  const spot = last.total_spot_fees - first.total_spot_fees;
  const total = last.total_fees - first.total_fees;
  // A counter that went back is not a fee: no window.
  if (!(spot >= 0) || !(total >= 0)) return null;
  return { from: first.time * 1000, to: last.time * 1000, spotUsd: spot / MICRO_USD, shareOfAllFees: total > 0 ? Math.min(1, spot / total) : null };
}

interface DayVolumes {
  pair: SpotPair;
  held: SpotDailyPair;
  /** Dollar volume per day, of the days asked. */
  usd: Map<number, number>;
}

/** The close of the quote on `day`, else its last one before; null when it has none. */
function closeAt(held: SpotDailyPair, day: number): number | null {
  let close: number | null = null;
  for (const [at, , value] of held.days) {
    if (at > day) break;
    close = value;
  }
  return close;
}

/**
 * A pair's volume per day in dollars, converted with its quote's own daily close; null when a day with volume has no
 * close to convert it with (the pair is then not read).
 */
function dollarDays(pair: SpotPair, held: SpotDailyPair, quote: SpotDailyPair | null | undefined, days: ReadonlySet<number>): Map<number, number> | null {
  const usd = new Map<number, number>();
  for (const [day, volume] of held.days) {
    if (!days.has(day) || volume === 0) continue;
    const price = pair.quote.index === SPOT_USDC_TOKEN_INDEX ? 1 : quote ? closeAt(quote, day) : null;
    if (price === null) return null;
    usd.set(day, volume * price);
  }
  return usd;
}

/** The volume of the whole market by complete UTC day, and what was read of it; null when no pair has its candles, or HYPE/USDC has none. */
export interface SpotDaysRead {
  data: SpotDays;
  /** The last day of `data`. */
  lastDay: number;
  /** The oldest read among the pairs counted. */
  readAt: number;
  sources: Array<SpotDailyPair['source']>;
}

/**
 * Every point sums the same pairs: those read up to the last day shown. That day is the last one over, or the last one
 * every pair was asked for while today's pass is still running.
 */
export function spotDays(model: SpotModel, copy: SpotDailyCopy, now: number): SpotDaysRead | null {
  const over = lastCompleteDay(now);
  const lastDay = copy.passedDay === null ? over : Math.min(over, copy.passedDay);
  const points: number[] = [];
  for (let day = firstKeptDay(now); day <= lastDay; day += SPOT_DAY_MS) points.push(day);
  const days = new Set(points);

  // A quote whose own candles stop before the last day has no close to give for it: its pairs are then not read.
  const usdcPairOf = (token: number): SpotDailyPair | undefined => {
    const pair = model.markets.get(token)?.usdcPair;
    const held = pair ? copy.pairs[pair.coin] : undefined;
    return held && held.through >= lastDay ? held : undefined;
  };
  const read: DayVolumes[] = [];
  for (const pair of model.pairs) {
    const held = copy.pairs[pair.coin];
    if (!held || held.through < lastDay) continue;
    const quote = pair.quote.index === SPOT_USDC_TOKEN_INDEX ? null : usdcPairOf(pair.quote.index);
    const usd = dollarDays(pair, held, quote, days);
    if (usd) read.push({ pair, held, usd });
  }
  if (read.length === 0 || points.length === 0) return null;

  const hype = read.filter(({ pair }) => isHypeBase(pair) && pair.quote.index === SPOT_USDC_TOKEN_INDEX);
  // The largest market of the section: without its candles its line would read 0, and the total a fraction of itself.
  if (hype.length === 0) return null;
  const others = read.filter((entry) => !hype.includes(entry));
  const total = (list: DayVolumes[], day: number): number => list.reduce((sum, { usd }) => sum + (usd.get(day) ?? 0), 0);
  return {
    data: { points: points.map((at) => ({ at, hypeUsdc: total(hype, at), others: total(others, at) })), pairsRead: read.length, pairsTotal: model.pairs.length },
    lastDay,
    readAt: Math.min(...read.map(({ held }) => held.readAt)),
    sources: [...new Set(read.map(({ held }) => held.source))],
  };
}

const numberOrNull = (raw: string | null | undefined): number | null => {
  const value = raw === null || raw === undefined || raw === '' ? Number.NaN : Number(raw);
  return Number.isFinite(value) ? value : null;
};

/** The sales of the last 30 days and those paid at the floor. The list writes HYPE amounts with a minus sign. */
function salesCount(sales: AuctionInfo[], now: number): { sales30d: number; atFloor30d: number } {
  const recent = sales.filter((sale) => sale.time > now - SPOT_AUCTION_SALES_WINDOW_MS && sale.time <= now);
  return { sales30d: recent.length, atFloor30d: recent.filter((sale) => Math.abs(Number(sale.deployGas)) === SPOT_AUCTION_FLOOR_HYPE).length };
}

/** The slot of the spot deploy auction; null when the state holds no slot this version can read. */
export function spotAuction(state: GasAuctionResponse, sales: AuctionInfo[] | null, now: number): SpotAuction | null {
  const slot = state.gasAuction;
  const startHype = numberOrNull(slot?.startGas);
  if (!slot || startHype === null || !Number.isFinite(slot.startTimeSeconds) || !Number.isFinite(slot.durationSeconds)) return null;
  // `endGas` is written once the slot is taken: there is no price left to pay.
  const soldHype = numberOrNull(slot.endGas);
  const counted = sales ? salesCount(sales, now) : { sales30d: null, atFloor30d: null };
  return {
    startAt: slot.startTimeSeconds * 1000,
    endAt: (slot.startTimeSeconds + slot.durationSeconds) * 1000,
    startHype,
    priceHype: soldHype === null ? numberOrNull(slot.currentGas) : null,
    soldHype,
    floorHype: SPOT_AUCTION_FLOOR_HYPE,
    ...counted,
  };
}
