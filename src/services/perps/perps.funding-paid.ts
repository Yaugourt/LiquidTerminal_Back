import {
  FUNDING_PAID_HIP3_HOT_MARKETS,
  FUNDING_PAID_HIP3_TAIL,
  FUNDING_PAID_NATIVE_TAIL,
  FUNDING_PAID_SETTLE_MS,
  FUNDING_PAID_SLOW_EVERY_HOURS,
} from '../../constants/perps.funding-paid';
import type { PerpsRows } from '../../contracts/perps/market-rows';
import type { PaidHourRow } from '../../repositories/prisma/perp-market-hourly.repository';
import { HOUR_MS } from './perps.history';
import { hourStartOf, paidHourOf } from './perps.market-hourly';
import { byOiThenId } from './perps.rows';

/*
 * The planning of the tail reads that fill `funding_paid`, without any I/O: which markets are read, which hours
 * of each, and how a payment becomes a row of the table (the hour convention is `paidHourOf`). The loops that
 * call the upstreams are in `perps.funding-paid.service.ts`.
 */

/** Native markets are read from HypeDexer every hour; HIP-3 markets from Hyperliquid, the largest hourly and the rest in a slot of their own. */
export type PaidTier = 'native' | 'hip3-hot' | 'hip3-slow';

/** A market a tail read may be made for. */
export interface PaidCandidate {
  /** The id as the market list and the table name it (`BTC`, `xyz:SOXL`). */
  id: string;
  /** Empty for a native market. */
  dex: string;
  tier: PaidTier;
}

/**
 * The markets of the snapshot with their tier, the largest open interest first (so a pass that runs out of
 * calls has read the markets that matter most). HIP-3 markets are ranked among themselves: the first
 * `FUNDING_PAID_HIP3_HOT_MARKETS` are read hourly.
 */
export function paidCandidates(perps: PerpsRows): PaidCandidate[] {
  let hip3Rank = 0;
  return [...perps.rows].sort(byOiThenId).map((row) => {
    if (row.dex === null) return { id: row.id, dex: '', tier: 'native' };
    hip3Rank++;
    return { id: row.id, dex: row.dex, tier: hip3Rank <= FUNDING_PAID_HIP3_HOT_MARKETS ? 'hip3-hot' : 'hip3-slow' };
  });
}

/** The label of the newest row whose payment can be read at `now`: the payment settles a minute after its hour. */
export const latestPaidHour = (now: number): number => hourStartOf(now - FUNDING_PAID_SETTLE_MS) - HOUR_MS;

/** The hour of the day-part a slow market is read in (one in six), so the 145 of them are not read in one burst: the same id always lands in the same slot. */
export function slotOf(id: string): number {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0) % FUNDING_PAID_SLOW_EVERY_HOURS;
}

/**
 * Whether a market is read in the pass for the newest payment `latest`, given the newest hour it has a paid
 * rate for (`lastPaid`, null when none in the span that was looked at). A market that is up to date is never
 * read. A native or hot HIP-3 market that is behind is read. A slow market is read in its slot, and at once
 * when it has nothing yet or is more than a whole period behind (an outage, or a market that just entered).
 */
export function isDue(candidate: PaidCandidate, lastPaid: number | null, latest: number): boolean {
  const behind = lastPaid === null ? Infinity : (latest - lastPaid) / HOUR_MS;
  if (behind < 1) return false;
  if (candidate.tier !== 'hip3-slow') return true;
  return behind > FUNDING_PAID_SLOW_EVERY_HOURS || Math.floor(latest / HOUR_MS) % FUNDING_PAID_SLOW_EVERY_HOURS === slotOf(candidate.id);
}

/** The most rates one call reads of a market. */
export const tailOf = (candidate: PaidCandidate): number => (candidate.tier === 'native' ? FUNDING_PAID_NATIVE_TAIL : FUNDING_PAID_HIP3_TAIL);

/** The hours one call reads, and the payment times that bracket them. */
export interface TailWindow {
  /** The first and the last table row (hour labels) the call is for. */
  firstHour: number;
  lastHour: number;
  /** The call's `startTime` and `endTime` (epoch ms, both inclusive): the payments of exactly those rows. */
  startTime: number;
  endTime: number;
}

/**
 * What to read for a market: from the hour after its last paid one, at most `tail` hours, up to the newest
 * payment `latest`; a market with nothing stored reads the last `tail` hours. Null when it is up to date. A
 * longer gap is filled over the next passes, `tail` hours at a time, oldest first.
 */
export function tailWindow(lastPaid: number | null, latest: number, tail: number): TailWindow | null {
  const firstHour = lastPaid === null ? latest - (tail - 1) * HOUR_MS : lastPaid + HOUR_MS;
  if (firstHour > latest) return null;
  const hours = Math.min(tail, (latest - firstHour) / HOUR_MS + 1);
  const lastHour = firstHour + (hours - 1) * HOUR_MS;
  // The payment of row H is made at H+1 and stamped up to a few hundred ms after it: the bracket takes whole hours.
  return { firstHour, lastHour, startTime: firstHour + HOUR_MS, endTime: lastHour + 2 * HOUR_MS - 1 };
}

/** One payment as an upstream reports it: the time of the payment and the hourly rate as text. */
export interface Payment {
  time: number;
  fundingRate: string | number;
}

/**
 * The payments of an answer. Throws when the answer is not a list (the table is then left untouched and the
 * next pass retries); a row that is not a payment is left out and counted.
 */
export function parsePayments(payload: unknown): { payments: Payment[]; invalid: number } {
  if (!Array.isArray(payload)) throw new Error('Unexpected fundingHistory payload');
  const payments: Payment[] = [];
  let invalid = 0;
  for (const row of payload as unknown[]) {
    const time = typeof row === 'object' && row !== null ? (row as Record<string, unknown>).time : undefined;
    const rate = typeof row === 'object' && row !== null ? (row as Record<string, unknown>).fundingRate : undefined;
    if (typeof time === 'number' && Number.isFinite(time) && (typeof rate === 'string' || typeof rate === 'number') && Number.isFinite(Number(rate)) && rate !== '') {
      payments.push({ time, fundingRate: rate });
    } else {
      invalid++;
    }
  }
  return { payments, invalid };
}

/**
 * The rows to store for a market from the payments of one call: each payment under the row of the hour it
 * covers (`paidHourOf`), those outside the hours asked for dropped, a row paid twice keeping the last.
 */
export function paidRowsOf(candidate: Pick<PaidCandidate, 'id' | 'dex'>, payments: readonly Payment[], window: TailWindow, source: string): PaidHourRow[] {
  const byHour = new Map<number, PaidHourRow>();
  for (const payment of [...payments].sort((a, b) => a.time - b.time)) {
    const hourMs = paidHourOf(payment.time);
    if (hourMs < window.firstHour || hourMs > window.lastHour) continue;
    byHour.set(hourMs, { market: candidate.id, dex: candidate.dex, hourMs, rate: Number(payment.fundingRate), paidAtMs: payment.time, source });
  }
  return [...byHour.values()];
}
