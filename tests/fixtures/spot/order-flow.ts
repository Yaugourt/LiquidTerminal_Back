/**
 * Made-up TWAP orders and large trades over the made-up market of `market.ts`: one pair quoted in a priced token, one in
 * a token without a price, one without a mid and without a trade, the token the site no longer lists, a coin no list
 * has, a perpetual. Every figure is invented.
 */
import type { LargeTrade } from '../../../src/contracts/perps/order-flow';
import type { TwapView } from '../../../src/contracts/perps/twap';
import type { IndexerTwap } from '../../../src/services/indexer/indexer-twaps.service';
import { buildTwapView } from '../../../src/services/perps/perps.twap';
import { NOW } from './market';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

const utc = (ms: number): string => new Date(ms).toISOString().replace('Z', '');

export function twapRow(twapId: number, coin: string, startedAgoMs: number, over: Partial<IndexerTwap> = {}): IndexerTwap {
  return {
    twapId, coin, status: 'activated', user: `0xW${twapId}`, side: 'B', sz: 100, executedSz: 0, executedNtl: 0, minutes: 120, reduceOnly: false, randomize: false,
    startTime: utc(NOW - startedAgoMs), updatedAt: utc(NOW - startedAgoMs), ...over,
  };
}

/** Running: ids 1 to 8. Ended in the window: 11 to 14. */
export const ROWS: IndexerTwap[] = [
  // @107, HYPE/USDC, mid 20: half of its two hours left, to buy.
  twapRow(1, '@107', HOUR, { sz: 1000, user: '0xAAA' }),
  // The same wallet selling on the same pair: a quarter left.
  twapRow(2, '@107', 90 * MINUTE, { sz: 400, side: 'A', user: '0xaaa' }),
  // @207, HYPE/QUSD, mid 40 QUSD, QUSD at 0.5 $.
  twapRow(3, '@207', 30 * MINUTE, { sz: 10, minutes: 60 }),
  // PURR/DUST: DUST has no price.
  twapRow(4, '@9', 10 * MINUTE, { sz: 5, minutes: 60 }),
  // DUST/USDC: no mid, and nothing traded in 24 hours.
  twapRow(5, '@3', 10 * MINUTE, { sz: 5, minutes: 60 }),
  // Ran out before now although the source still lists it.
  twapRow(6, '@107', 3 * HOUR, { sz: 7 }),
  // The token the site no longer lists, a coin no list has, a perpetual.
  twapRow(7, '@4', HOUR, { sz: 1e9 }),
  twapRow(8, '@999', HOUR, { sz: 1e9 }),
  twapRow(9, 'BTC', HOUR),
  twapRow(11, '@107', 5 * HOUR, { status: 'finished', sz: 10, executedSz: 10, executedNtl: 200, minutes: 30 }),
  twapRow(12, '@207', 6 * HOUR, { status: 'terminated', sz: 20, executedSz: 2, executedNtl: 80, minutes: 60, user: '0xAAA' }),
  twapRow(13, '@107', 2 * HOUR, { status: 'error: Insufficient spot balance', sz: 50, executedSz: 1, executedNtl: 20, side: 'A' }),
  twapRow(14, '@5', 4 * HOUR, { status: 'error: Insufficient spot balance', sz: 50 }),
];

const runningOf = (rows: IndexerTwap[]): IndexerTwap[] => rows.filter((row) => row.status === 'activated');

export function twapView(o: { rows?: IndexerTwap[]; readAt?: number; recentCut?: boolean; runningCut?: boolean } = {}): TwapView {
  const rows = o.rows ?? ROWS;
  return buildTwapView({ recent: rows, running: runningOf(rows), recentCut: o.recentCut ?? false, runningCut: o.runningCut ?? false, rowCap: 6_000, readAt: o.readAt ?? NOW - 10_000 });
}

export function largeTrade(tid: number, coin: string, agoMs: number, notionalUsd: number, takerSide: LargeTrade['takerSide'] = 'B'): LargeTrade {
  return { tid, time: NOW - agoMs, coin, notionalUsd, px: 20, takerSide, takerBasis: takerSide === null ? null : 'flag', liquidation: null, dir: null, buyer: '0xb', seller: '0xs' };
}
