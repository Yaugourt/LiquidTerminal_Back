import {
  HLP_COMPARE_MIN_DAYS,
  HLP_DAILY_FIRST_ROWS,
  HLP_DAILY_KEEP_DAYS,
  HLP_DAILY_ROWS,
  HLP_DAILY_STALE_MS,
  HLP_DAY_EMPTY_HOURS,
  HLP_DAY_MAX_MS,
  HLP_DAY_MIN_MS,
} from '../../constants/vaults.hlp-daily';
import { DAY_MS } from '../../constants/vaults';
import { HLP_DAILY_REASON, type HlpFollowers, type HlpResultDay, type HlpResults, type VaultsHlpDaily } from '../../contracts/vaults/hlp-daily';
import type { VaultsBlock } from '../../contracts/vaults/status';
import { NO_TRIES, type PaidTries } from '../../utils/paid-read-guard';
import type { SeriesPoint, VaultReading } from './vaults.reading';
import { usd } from './vaults.numbers';

/*
 * The daily record of HLP, pure. Two sources, for one reason: the data source's daily snapshot of HLP counts its followers,
 * which Hyperliquid does not, but its `accountValue` is not the value of HLP: its documented example gives $48.6M for
 * 19 Sep 2026, when Hyperliquid's own series read $187.5M three days before and $183.0M eleven days after. It fits HLP's own
 * perp account without the inner vaults (`perpAllTime`: $48.1M three days before). So its value and `totalRawPnl` are not
 * used: the value and the result of a day come from Hyperliquid's series, already held.
 *
 * What the result is: `pnlHistory` of the `month` window of HLP's `vaultDetails`. It is the vault's own gain, deposits and
 * withdrawals out, inner vaults included. Checked on 2026-12-29 on Hyperliquid's public API: over 30 days, day by day, it
 * equals the change of `accountValueHistory` less the net deposits of HLP's ledger, to the dollar; and its month (+$827,784)
 * is that of HLP's own perp account (`perpMonth`, +$575,919) plus those of its seven inner vaults (+$252,437), within $600.
 */

const HOUR_MS = 3_600_000;
export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const dayStart = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;

/** A day as stored. `liquidatedUsd` is absent until it was looked for. */
export interface StoredDay {
  from: number;
  to: number;
  resultUsd: number;
  valueUsd: number;
  liquidatedUsd?: number | null;
}
export interface HlpDailyStore {
  days: Record<string, StoredDay>;
  /** The time of the oldest liquidation of our table (null: it holds none). Absent until the table was read. */
  liquidationsSince?: number | null;
  /** The UTC day the results were last recorded on, and when Hyperliquid was read for them. */
  madeOn: string | null;
  madeAt: number | null;
  followers: Record<string, { at: number; count: number }>;
  /** The same of the follower counts. */
  countedOn: string | null;
  countedAt: number | null;
  /** Why the paid read is over for good, until the key is deleted. */
  stopped: 'not_covered' | 'unreadable' | null;
  tries: PaidTries;
}
export const EMPTY_STORE: HlpDailyStore = { days: {}, madeOn: null, madeAt: null, followers: {}, countedOn: null, countedAt: null, stopped: null, tries: NO_TRIES };

/**
 * The result of each closed day of Hyperliquid's 30 day series: its gain at the last point of the day less its gain at the
 * last point of the day before. The gain counts from the start of a window that slides, so only a difference within ONE
 * reading means something: that is why the results are stored and not the gains.
 */
export function resultsOf(month: readonly SeriesPoint[], now: number): Record<string, StoredDay> {
  const last = new Map<string, SeriesPoint>();
  for (const point of month) last.set(dayOf(point[0]), point);
  const found: Record<string, StoredDay> = {};
  for (const [day, point] of last) {
    const before = last.get(dayOf(point[0] - DAY_MS));
    if (!before || day === dayOf(now)) continue;
    const span = point[0] - before[0];
    if (span < HLP_DAY_MIN_MS || span > HLP_DAY_MAX_MS) continue;
    found[day] = { from: before[0], to: point[0], resultUsd: usd(point[2] - before[2]), valueUsd: point[1] };
  }
  return found;
}

/** The stored days and the new ones, oldest first, without those past what is kept. A stored day stays as first read: Hyperliquid thins its series with age. */
export function mergedDays(stored: Record<string, StoredDay>, found: Record<string, StoredDay>, now: number): Record<string, StoredDay> {
  const oldest = dayOf(now - HLP_DAILY_KEEP_DAYS * DAY_MS);
  return Object.fromEntries(Object.entries({ ...found, ...stored }).filter(([day]) => day >= oldest).sort(([a], [b]) => (a < b ? -1 : 1)));
}

const hourOf = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS;

/** The first hour a day without its liquidated value needs; null when every day was looked for. */
export function liquidationsFrom(days: Record<string, StoredDay>): number | null {
  const starts = Object.values(days).filter((row) => row.liquidatedUsd === undefined).map((row) => hourOf(row.from));
  return starts.length === 0 ? null : Math.min(...starts);
}

/**
 * The liquidated value of each day that has none yet, from the hours of our table (`hour start -> dollars`; an hour with no
 * liquidation has no entry). Whole hours: from the one `from` falls in to the one before `to`. A day with more than
 * two empty hours is null: some liquidation happens in nearly every hour, so the table was not being filled.
 */
export function withLiquidations(days: Record<string, StoredDay>, hours: ReadonlyMap<number, number>): Record<string, StoredDay> {
  return Object.fromEntries(
    Object.entries(days).map(([day, row]) => {
      if (row.liquidatedUsd !== undefined) return [day, row];
      let sum = 0;
      let empty = 0;
      for (let hour = hourOf(row.from); hour < hourOf(row.to); hour += HOUR_MS) {
        const value = hours.get(hour);
        if (value === undefined) empty++;
        else sum += value;
      }
      return [day, { ...row, liquidatedUsd: empty > HLP_DAY_EMPTY_HOURS ? null : usd(sum) }];
    })
  );
}

/** How many days to ask the data source: 90 the first time, then ten, or as many as were missed. */
export function rowsToAsk(followers: HlpDailyStore['followers'], now: number): number {
  const days = Object.keys(followers).sort();
  if (days.length === 0) return HLP_DAILY_FIRST_ROWS;
  const newest = days[days.length - 1];
  const missed = Math.round((dayStart(now) - Date.parse(`${newest}T00:00:00Z`)) / DAY_MS) + 1;
  return Math.min(HLP_DAILY_FIRST_ROWS, Math.max(HLP_DAILY_ROWS, missed));
}

/** The follower counts of an answer by UTC day, the running day left out. `empty`: no row. `unreadable`: rows, and no count in them. */
export function readFollowers(answer: unknown, now: number): HlpDailyStore['followers'] | 'empty' | 'unreadable' {
  if (!Array.isArray(answer)) return 'unreadable';
  if (answer.length === 0) return 'empty';
  const found: HlpDailyStore['followers'] = {};
  let read = 0;
  for (const row of answer as ({ time?: unknown; followerCount?: unknown } | null)[]) {
    const at = row?.time;
    const count = row?.followerCount;
    if (typeof at !== 'number' || !Number.isInteger(at) || typeof count !== 'number' || !Number.isInteger(count) || count < 0) continue;
    read++;
    const day = dayOf(at);
    if (day < dayOf(now) && !(found[day]?.at > at)) found[day] = { at, count };
  }
  return read === 0 ? 'unreadable' : found;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return usd(sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2);
}

export function buildResults(store: Pick<HlpDailyStore, 'days' | 'liquidationsSince'>): HlpResults {
  const days: HlpResultDay[] = Object.entries(store.days).map(([day, row]) => ({ day, from: row.from, to: row.to, resultUsd: row.resultUsd, liquidatedUsd: row.liquidatedUsd ?? null }));
  const drawn = days.filter((row): row is HlpResultDay & { liquidatedUsd: number } => row.liquidatedUsd !== null).sort((a, b) => b.liquidatedUsd - a.liquidatedUsd);
  const group = (rows: readonly HlpResultDay[]) => ({ days: rows.length, up: rows.filter((row) => row.resultUsd > 0).length, medianUsd: median(rows.map((row) => row.resultUsd)) });
  const quarter = Math.floor(drawn.length / 4);
  const span = days.length === 0 ? 0 : Math.round((Date.parse(days[days.length - 1].day) - Date.parse(days[0].day)) / DAY_MS) + 1;
  return {
    days,
    daysWithoutLiquidations: days.length - drawn.length,
    daysMissing: span - days.length,
    liquidationsSince: store.liquidationsSince === undefined ? null : { at: store.liquidationsSince },
    compare: drawn.length < HLP_COMPARE_MIN_DAYS ? null : { heavy: { ...group(drawn.slice(0, quarter)), fromUsd: drawn[quarter - 1].liquidatedUsd }, others: group(drawn.slice(quarter)) },
  };
}

export function buildFollowers(store: HlpDailyStore, hlp: VaultReading | null): HlpFollowers {
  const followers = Object.values(store.followers).sort((a, b) => a.at - b.at);
  const first = followers[0].at - DAY_MS;
  const last = followers[followers.length - 1].at + DAY_MS;
  const readings = new Map<number, number>();
  for (const [at, value] of hlp?.series.allTime ?? []) readings.set(at, value);
  for (const row of Object.values(store.days)) readings.set(row.to, row.valueUsd);
  const value = [...readings].filter(([at]) => at >= first && at <= last).map(([at, worth]) => ({ at, usd: worth })).sort((a, b) => a.at - b.at);
  const countAt = (at: number): number | null => {
    const near = followers.reduce((best, row) => (Math.abs(row.at - at) < Math.abs(best.at - at) ? row : best));
    return Math.abs(near.at - at) <= DAY_MS ? near.count : null;
  };
  const both = value.flatMap((point) => {
    const count = countAt(point.at);
    return count === null ? [] : [{ ...point, count }];
  });
  const [a, b] = [both[0], both[both.length - 1]];
  return { followers, value, change: both.length < 2 ? null : { from: a.at, to: b.at, followers: [a.count, b.count], valueUsd: [a.usd, b.usd] } };
}

const none = (reason: string): VaultsBlock<never> => ({ status: 'unavailable', readAt: null, readTo: null, reasons: [reason], data: null });

/** The answer. `counting`: the switch of the follower counts. */
export function buildHlpDaily(store: HlpDailyStore, hlp: VaultReading | null, counting: boolean, now: number): VaultsHlpDaily {
  /** `newest`: the time of the last figure, when a source that answers may still answer old ones. */
  const block = <T>(readAt: number | null, empty: string | null, build: () => T, partial: (data: T) => boolean = () => false, newest: number | null = readAt): VaultsBlock<T> => {
    if (empty !== null || readAt === null) return none(empty ?? HLP_DAILY_REASON.WAITING);
    const data = build();
    const stale = now - Math.min(readAt, newest ?? readAt) > HLP_DAILY_STALE_MS;
    return { status: stale ? 'stale' : partial(data) ? 'partial' : 'ok', readAt, readTo: readAt, reasons: stale ? [HLP_DAILY_REASON.STALE] : [], data };
  };
  const noFollowers = !counting ? HLP_DAILY_REASON.OFF : store.stopped === 'not_covered' ? HLP_DAILY_REASON.NOT_COVERED : store.stopped === 'unreadable' ? HLP_DAILY_REASON.UNREADABLE : HLP_DAILY_REASON.WAITING;
  return {
    results: block(store.madeAt, Object.keys(store.days).length === 0 ? HLP_DAILY_REASON.WAITING : null, () => buildResults(store)),
    followers: block(
      store.countedAt,
      !counting || Object.keys(store.followers).length === 0 ? noFollowers : null,
      () => buildFollowers(store, hlp),
      (data) => data.value.length === 0,
      Math.max(...Object.values(store.followers).map((row) => row.at))
    ),
  };
}
