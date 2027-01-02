import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidStableClient } from '../../clients/hyperliquid/stable/stable.client';
import { EvmBudgetError, HyperEvmClient } from '../../clients/hyperevm/hyperevm.client';
import { DAY_MS, DETAILS_CADENCE, EVM_BLOCK_MAX_AGE_MS, HOURS_KEPT, HOUR_MS, OTHER_DETAILS_MS, SETTLE_MS, STABLECOINS, SUPPLY_SYMBOLS, SUPPLY_TOKENS, TOP_HOLDERS_SHOWN, type SupplySymbol } from '../../constants/stable';
import type { Mints } from '../../contracts/stable/supply';
import { Hip3DigestService } from '../hip3/hip3.digest.service';
import { isReserveYieldPayment, RY_INTEREST_ADDRESS } from '../revenue/reserve-yield.ledger';
import { TokenHoldersService } from '../spot/tokenHolders.service';
import { isRefusal, ReadRefusedError, type Copy } from './stable.copies';
import { readFlows, USDC_SYSTEM, type FlowsCopy } from './stable.flows';
import type { CandlesCopy, DetailsCopy, Hip3Dex, HoldersList } from './stable.inputs';
import type { SpotList } from './stable.list';
import { readMints } from './stable.mints';
import { figure } from './stable.numbers';
import { mergeCandles, mergeHours, readBook, readCandles, type Book } from './stable.peg';
import { addToTrail, indexOf, readEvmSupplies, reserveOf, spotBalance, SUPPLY_CALLS, systemOf, type CoreBalances, type SupplyCopy } from './stable.supply';
import { readBalances, readLedgerUpdates, type InterestLedger } from './stable.yield';

/** Everything the section reads that it does not find in a copy another part of the back keeps. */
export interface StableUpstream {
  hyperliquid: Pick<HyperliquidStableClient, 'spotBalances' | 'tokenDetails' | 'book' | 'candles' | 'ledger'>;
  evm: Pick<HyperEvmClient, 'readContracts' | 'block' | 'logs'>;
  /** Is there Hyperliquid weight to spare in this minute? */
  hasRoom: () => boolean;
  hip3: () => Promise<Copy<Hip3Dex[]> | null>;
  holders: (symbol: SupplySymbol) => Promise<Copy<HoldersList> | null>;
}
export const defaultUpstream = (): StableUpstream => ({
  hyperliquid: HyperliquidStableClient.getInstance(),
  evm: HyperEvmClient.getInstance(),
  hasRoom: hyperliquidHasRoom,
  hip3: readHip3,
  holders: readHolders,
});

const needRoom = (upstream: StableUpstream): void => {
  if (!upstream.hasRoom()) throw new ReadRefusedError();
};
/** The section's own HyperEVM budget spent is a refusal, not a failure. */
async function onEvm<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    throw error instanceof EvmBudgetError ? new ReadRefusedError() : error;
  }
}

/* Copies of the rest of the back: no upstream call of ours */

/** Null when the collateral of the DEXs is not known: "no DEX" would be false. */
async function readHip3(): Promise<Copy<Hip3Dex[]> | null> {
  const read = await Hip3DigestService.getInstance().get();
  const dexes = read?.built?.digest.dexes;
  if (!read || !dexes || dexes.every(({ collateral }) => collateral === null)) return null;
  return {
    readAt: read.snapshot.inputs.hip3At ?? read.snapshot.updatedAt,
    data: dexes.map(({ dex, fullName, collateral, markets, volumeUsd, oiUsd }) => ({
      dex, name: fullName, collateral: collateral?.tokenId ?? null, listed: markets.listed, live: markets.live, halted: markets.halted, volumeUsd: volumeUsd ?? 0, openInterestUsd: oiUsd ?? 0,
    })),
  };
}
async function readHolders(symbol: SupplySymbol): Promise<Copy<HoldersList> | null> {
  const extra = 1 + SUPPLY_TOKENS[symbol].parked.length;
  const page = await TokenHoldersService.getInstance().getHoldersPage(symbol, 1, TOP_HOLDERS_SHOWN + extra);
  if (!(page.lastUpdate > 0)) return null;
  return { readAt: page.lastUpdate * 1000, data: { holders: page.holdersCount, total: page.totalBalance, rows: page.holders.map(({ address, amount }) => ({ address: address.toLowerCase(), units: amount })) } };
}

/* Supplies: 3 balances (weight 6) and one HyperEVM call */

export async function readSupply(upstream: StableUpstream, previous: SupplyCopy | null, now: () => number): Promise<SupplyCopy> {
  needRoom(upstream);
  const balance = async (address: string, symbol: SupplySymbol): Promise<number> => spotBalance(await upstream.hyperliquid.spotBalances(address), indexOf(symbol));
  const core = Promise.all(
    SUPPLY_SYMBOLS.map(async (symbol): Promise<[SupplySymbol, CoreBalances]> => {
      const [system, ...parked] = await Promise.all([systemOf(symbol), ...SUPPLY_TOKENS[symbol].parked].map((address) => balance(address, symbol)));
      return [symbol, { system, parked: parked.reduce((sum, value) => sum + value, 0) }];
    })
  );
  const [balances, answer] = await Promise.all([core, onEvm(upstream.evm.readContracts(SUPPLY_CALLS))]);
  if (now() - answer.block.at > EVM_BLOCK_MAX_AGE_MS) throw new Error('The HyperEVM node is behind');
  const evm = readEvmSupplies(answer);
  return { core: Object.fromEntries(balances) as SupplyCopy['core'], evm, trail: addToTrail(previous?.trail ?? [], evm.block.at, reserveOf(evm)) };
}

/* Declared maximums: weight 20 each */

const isCounted = (symbol: string): boolean => (SUPPLY_SYMBOLS as readonly string[]).includes(symbol);
export async function readDetails(upstream: StableUpstream, previous: DetailsCopy | null, now: number): Promise<DetailsCopy> {
  needRoom(upstream);
  const old = (symbol: string, limit: number): boolean => now - (previous?.[symbol]?.at ?? 0) >= limit;
  const due = STABLECOINS.filter(({ symbol, readMaximum }) =>
    isCounted(symbol) ? old(symbol, DETAILS_CADENCE.everyMs) : readMaximum && old(symbol, previous?.[symbol]?.maxSupply === null ? DETAILS_CADENCE.everyMs : OTHER_DETAILS_MS)
  );
  const read = await Promise.all(
    due.map(async ({ symbol, tokenId }) => {
      try {
        const details = (await upstream.hyperliquid.tokenDetails(tokenId)) as { maxSupply?: string } | null;
        return [symbol, { maxSupply: figure(details?.maxSupply, 'maxSupply'), at: now }] as const;
      } catch (error) {
        // Hyperliquid answers 500 for some tokens: "not read" for that one, tried again in an hour.
        if (isCounted(symbol) || isRefusal(error)) throw error;
        return [symbol, { maxSupply: null, at: now }] as const;
      }
    })
  );
  return { ...previous, ...Object.fromEntries(read) };
}

/* Books: weight 2 each */

export async function readBooks(upstream: StableUpstream, list: SpotList): Promise<Record<string, Book>> {
  needRoom(upstream);
  const pairs = list.listed.flatMap(({ symbol, known, status, pair }) => (pair && symbol !== 'USDC' && (status === 'counted' || known.thinMarket) ? [{ symbol, coin: pair.coin, counted: status === 'counted' }] : []));
  const books = await Promise.all(
    pairs.map(async ({ symbol, coin, counted }) => {
      try {
        return [[symbol, readBook(await upstream.hyperliquid.book(coin))] as const];
      } catch (error) {
        // A thin market is an extra; without the book of a counted one there is no reading.
        if (counted || isRefusal(error)) throw error;
        return [];
      }
    })
  );
  return Object.fromEntries(books.flat());
}

/* Candles: 20, plus 1 per 60 candles */

export async function readCandlesOf(upstream: StableUpstream, list: SpotList, interval: '1h' | '1d', previous: CandlesCopy | null, now: number): Promise<CandlesCopy> {
  needRoom(upstream);
  const step = interval === '1h' ? HOUR_MS : DAY_MS;
  const end = Math.floor((now - SETTLE_MS) / step) * step;
  // The last bucket kept is read again: it may have been taken before its last trade was in.
  const from = previous ? previous.end - step : interval === '1h' ? end - HOURS_KEPT * HOUR_MS : 0;
  const rows = await Promise.all(
    SUPPLY_SYMBOLS.map(async (symbol) => {
      const coin = list.listed.find((row) => row.symbol === symbol)?.pair?.coin;
      if (!coin) throw new Error('A counted stablecoin has no pair against USDC');
      const read = readCandles(await upstream.hyperliquid.candles(coin, interval, from, end - 1));
      const kept = previous?.rows[symbol] ?? [];
      return [symbol, interval === '1h' ? mergeHours(kept, read, end) : mergeCandles(kept, read, step, end)];
    })
  );
  return { end, rows: Object.fromEntries(rows) as CandlesCopy['rows'] };
}

/* Ledgers: weight 20 a page */

export const readFlowsCopy = (upstream: StableUpstream, previous: FlowsCopy | null, now: number, pages?: number): Promise<FlowsCopy> =>
  readFlows(previous, now, async (startTime, endTime) => {
    needRoom(upstream);
    return upstream.hyperliquid.ledger(USDC_SYSTEM, startTime, endTime);
  }, pages);

export async function readInterestLedger(upstream: StableUpstream): Promise<InterestLedger> {
  needRoom(upstream);
  const [updates, balances] = await Promise.all([
    upstream.hyperliquid.ledger(RY_INTEREST_ADDRESS, 0),
    upstream.hyperliquid.spotBalances(RY_INTEREST_ADDRESS).then(readBalances).catch((error: unknown) => {
      if (isRefusal(error)) throw error;
      return null;
    }),
  ]);
  return { updates: readLedgerUpdates(updates), balances };
}

export async function readOtherLedgers(upstream: StableUpstream): Promise<Record<SupplySymbol, { transfers: number; payments: number }>> {
  needRoom(upstream);
  const read = await Promise.all(
    SUPPLY_SYMBOLS.map(async (symbol) => {
      const account = systemOf(symbol).replace('0x2', '0x5');
      const updates = readLedgerUpdates(await upstream.hyperliquid.ledger(account, 0));
      // Same rule as USDC's payments: 1,000 units or more, in its own token, from outside.
      const payments = updates.filter(({ time, hash, delta }) => delta.destination?.toLowerCase() === account && isReserveYieldPayment({ time, hash, delta: { ...delta, destination: RY_INTEREST_ADDRESS, token: delta.token === symbol ? 'USDC' : 'other' } }));
      return [symbol, { transfers: updates.length, payments: payments.length }];
    })
  );
  return Object.fromEntries(read) as Record<SupplySymbol, { transfers: number; payments: number }>;
}

/* Mints and burns: 3 HyperEVM calls */

export const readMintsOf = (upstream: StableUpstream): Promise<Mints> => onEvm(readMints(upstream.evm));
