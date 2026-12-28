import { SPOT_TWAP_ERRORS_PER_PAIR, SPOT_TWAP_REASON_CHARS } from '../../../constants/spot';
import { twapStatusGroupSchema, type TwapOrder, type TwapSpot, type TwapSpotError, type TwapSpotPair, type TwapSpotStatus, type TwapStatusGroup } from '../../../contracts/perps/twap';
import type { IndexerTwap } from '../../indexer/indexer-twaps.service';

/*
 * What the shared TWAP view keeps of the spot TWAPs, from the same rows as its perpetual figures: tallies per pair and
 * status, the orders that ended in error with their reason, and the running orders the view's list left out. Pure.
 * Pairs are named by their coin: which of them are listed is for the reader to say, with the market.
 */

/** One spot row of the window with what the view's builder has already worked out of it. */
export interface SpotTwapRow {
  row: IndexerTwap;
  group: TwapStatusGroup;
  startMs: number;
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/** The text after "error:" in a status, as the source words it; null when it says no more than "error". */
export function errorReason(status: string): string | null {
  const reason = status.trim().replace(/^error\s*:?/i, '').trim();
  return reason === '' ? null : reason.slice(0, SPOT_TWAP_REASON_CHARS);
}

interface StatusTally extends Omit<TwapSpotStatus, 'users'> {
  users: Set<string>;
}

interface PairTally {
  statuses: Map<TwapStatusGroup, StatusTally>;
  reasons: Map<string | null, number>;
  errors: TwapSpotError[];
}

function errorOf({ row, startMs }: SpotTwapRow): TwapSpotError | null {
  const sz = num(row.sz);
  if (sz === 0 || typeof row.user !== 'string' || (row.side !== 'B' && row.side !== 'A')) return null;
  return {
    twapId: row.twapId,
    coin: row.coin,
    side: row.side,
    sz,
    minutes: num(row.minutes),
    startMs,
    user: row.user.toLowerCase(),
    executedSz: num(row.executedSz),
    executedQuote: num(row.executedNtl),
    reason: errorReason(String(row.status)),
  };
}

const newestFirst = (a: { startMs: number; twapId: number }, b: { startMs: number; twapId: number }): number => b.startMs - a.startMs || a.twapId - b.twapId;

function tallyOf(tallies: Map<string, PairTally>, coin: string): PairTally {
  let tally = tallies.get(coin);
  if (!tally) tallies.set(coin, (tally = { statuses: new Map(), reasons: new Map(), errors: [] }));
  return tally;
}

function add(tally: PairTally, entry: SpotTwapRow): void {
  const { row, group } = entry;
  let status = tally.statuses.get(group);
  if (!status) tally.statuses.set(group, (status = { status: group, n: 0, sz: 0, executedSz: 0, executedQuote: 0, minutes: 0, users: new Set() }));
  status.n += 1;
  status.sz += num(row.sz);
  status.executedSz += num(row.executedSz);
  status.executedQuote += num(row.executedNtl);
  status.minutes += num(row.minutes);
  if (typeof row.user === 'string') status.users.add(row.user.toLowerCase());
  if (group !== 'error') return;
  const reason = errorReason(String(row.status));
  tally.reasons.set(reason, (tally.reasons.get(reason) ?? 0) + 1);
  const error = errorOf(entry);
  if (error) tally.errors.push(error);
}

function pairOf(coin: string, tally: PairTally): TwapSpotPair {
  return {
    coin,
    statuses: twapStatusGroupSchema.options.flatMap((group) => {
      const status = tally.statuses.get(group);
      return status ? [{ ...status, users: [...status.users].sort() }] : [];
    }),
    errorReasons: [...tally.reasons].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n || (a.reason ?? '').localeCompare(b.reason ?? '')),
  };
}

/**
 * The spot part of the view. `rows` are the spot TWAPs started in the covered window, one per id; `running` every
 * running order read, newest first; `listed` the orders the view's own list keeps.
 */
export function spotTwapTally(rows: readonly SpotTwapRow[], running: readonly TwapOrder[], listed: readonly TwapOrder[]): TwapSpot {
  const tallies = new Map<string, PairTally>();
  for (const entry of rows) add(tallyOf(tallies, entry.row.coin), entry);
  const pairs = [...tallies].sort(([a], [b]) => a.localeCompare(b));
  const kept = new Set(listed.map((order) => order.twapId));
  return {
    pairs: pairs.map(([coin, tally]) => pairOf(coin, tally)),
    errors: pairs.flatMap(([, tally]) => tally.errors.sort(newestFirst).slice(0, SPOT_TWAP_ERRORS_PER_PAIR)).sort(newestFirst),
    olderOrders: running.filter((order) => !order.isPerp && !kept.has(order.twapId)),
  };
}
