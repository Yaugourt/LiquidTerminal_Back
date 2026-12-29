import { OFF_HOURS_FIRST_DAYS, OFF_HOURS_KEEP_DAYS, OFF_HOURS_MARKET_TRIES, OFF_HOURS_RETRY_MS, OFF_HOURS_SETTLE_MS, OFF_HOURS_STALE_MS } from '../../constants/hip3.off-hours';
import { OFF_HOURS_REASON, type Hip3OffHours, type OffHoursDay } from '../../contracts/hip3/off-hours';
import { blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import { addDays, NYSE_CALENDAR_FIRST, NYSE_CALENDAR_LAST, nyClosedHour, nyDayKind, nyMidnight, nyTime } from './nyse-calendar';

/* The record of the off-hours share, pure: which days to read next, what a market's candles add, and the answer. */

/** Dollars of one New York day: all of it, and the part outside the session. */
type Sums = [total: number, closed: number];

/** One read in progress: the days `from` to `to` of each market, kept until all are in (or given up on). */
export interface OffHoursJob {
  from: string;
  to: string;
  markets: string[];
  done: Record<string, Record<string, Sums>>;
  fails: Record<string, number>;
}

export interface OffHoursStore {
  days: Record<string, { total: number; closed: number; markets: number }>;
  /** The markets of the last read finished, and when. */
  markets: string[];
  readAt: number | null;
  job: OffHoursJob | null;
  /** When the last read of a market failed, until one succeeds. Kept outside the job: the next job waits too. */
  failedAt: Record<string, number>;
}

export const emptyOffHoursStore = (): OffHoursStore => ({ days: {}, markets: [], readAt: null, job: null, failedAt: {} });

/** The last New York day that is over (and settled) at `now`. */
export const lastClosedDay = (now: number): string => addDays(nyTime(now - OFF_HOURS_SETTLE_MS).date, -1);

/** The days still to read among the last `OFF_HOURS_FIRST_DAYS`: the span from the oldest missing to the newest, or null. */
export function missingSpan(store: OffHoursStore, now: number): { from: string; to: string } | null {
  const last = lastClosedDay(now);
  const missing: string[] = [];
  for (let back = OFF_HOURS_FIRST_DAYS - 1; back >= 0; back -= 1) {
    const day = addDays(last, -back);
    if (day >= NYSE_CALENDAR_FIRST && day <= NYSE_CALENDAR_LAST && !store.days[day]) missing.push(day);
  }
  return missing.length === 0 ? null : { from: missing[0], to: missing[missing.length - 1] };
}

/** Still to be read: not read yet, and not given up on. */
const open = (job: OffHoursJob, market: string): boolean => !job.done[market] && (job.fails[market] ?? 0) < OFF_HOURS_MARKET_TRIES;

/** The markets a look reads: the open ones, but those whose last read failed too recently. */
export function marketsDue(store: OffHoursStore, now: number): string[] {
  const job = store.job;
  if (!job) return [];
  return job.markets.filter((market) => open(job, market) && now - (store.failedAt[market] ?? -Infinity) >= OFF_HOURS_RETRY_MS);
}

/** Whether the job has its markets all, or gave up on the rest: its days can be written. */
export const jobSettled = (job: OffHoursJob): boolean => !job.markets.some((market) => open(job, market));

/** One market read: its days kept in the job. An answer with no candle is an answer: the market traded nothing. */
export function withRead(store: OffHoursStore, market: string, sums: Record<string, Sums>): OffHoursStore {
  const job = store.job;
  if (!job) return store;
  const failedAt = Object.fromEntries(Object.entries(store.failedAt).filter(([id]) => id !== market));
  return { ...store, failedAt, job: { ...job, done: { ...job.done, [market]: sums } } };
}

/** A read of a market that failed: counted, and the market waits. */
export function withFailure(store: OffHoursStore, market: string, now: number): OffHoursStore {
  const job = store.job;
  if (!job) return store;
  return { ...store, failedAt: { ...store.failedAt, [market]: now }, job: { ...job, fails: { ...job.fails, [market]: (job.fails[market] ?? 0) + 1 } } };
}

/** The times of the candles of a job: from New York's midnight of the first day to the end of the last. */
export const jobWindow = (job: OffHoursJob): { startTime: number; endTime: number } => ({ startTime: nyMidnight(job.from), endTime: nyMidnight(addDays(job.to, 1)) - 1 });

/** One market's days from its hourly candles. A candle outside the window, or with no readable figure, is left out. */
export function daySums(candles: readonly unknown[], window: { startTime: number; endTime: number }): Record<string, Sums> {
  const days: Record<string, Sums> = {};
  const seen = new Set<number>();
  for (const candle of candles) {
    const { t, c, v } = (candle ?? {}) as { t?: unknown; c?: unknown; v?: unknown };
    const usd = Number(c) * Number(v);
    if (typeof t !== 'number' || t < window.startTime || t > window.endTime || seen.has(t) || !Number.isFinite(usd) || usd < 0) continue;
    seen.add(t);
    const sums = (days[nyTime(t).date] ??= [0, 0]);
    sums[0] += usd;
    if (nyClosedHour(t)) sums[1] += usd;
  }
  return days;
}

/** The job's days added to the record. Null job or a job with no market read: the record is left as it is. */
export function foldJob(store: OffHoursStore, now: number): OffHoursStore {
  const job = store.job;
  if (!job) return store;
  const read = Object.values(job.done);
  if (read.length === 0) return { ...store, job: null };
  const days = { ...store.days };
  for (let day = job.from; day <= job.to; day = addDays(day, 1)) {
    const traded = read.map((market) => market[day]).filter((sums): sums is Sums => sums !== undefined && sums[0] > 0);
    days[day] = {
      total: Math.round(traded.reduce((sum, [total]) => sum + total, 0)),
      closed: Math.round(traded.reduce((sum, [, closed]) => sum + closed, 0)),
      markets: traded.length,
    };
  }
  const kept = Object.fromEntries(Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).slice(-OFF_HOURS_KEEP_DAYS));
  return { ...store, days: kept, markets: job.markets.filter((market) => job.done[market]), readAt: now, job: null };
}

function recordPart(store: OffHoursStore | null, now: number): Part {
  if (store === null) return missingPart(OFF_HOURS_REASON.OFF);
  if (store.readAt === null || !Object.values(store.days).some((day) => day.total > 0)) return missingPart(OFF_HOURS_REASON.NOT_READ);
  const status = ageStatus(store.readAt, now, OFF_HOURS_STALE_MS);
  return { status, readAt: store.readAt, source: ['hyperliquid'], reasons: status === 'stale' ? [OFF_HOURS_REASON.STALE] : [] };
}

/** The answer. `store` null: the switch is off. A day with no trade read is not in it. */
export function buildOffHours(store: OffHoursStore | null, now: number): Hip3OffHours {
  return {
    block: blockNeedingAll([recordPart(store, now)], () => {
      const record = required(store);
      const days: OffHoursDay[] = Object.entries(record.days)
        .filter(([, day]) => day.total > 0)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([day, sums]) => ({ day, kind: nyDayKind(day), volumeUsd: sums.total, closedUsd: sums.closed, markets: sums.markets }));
      return { days, markets: record.markets };
    }),
  };
}
