import { PROJECTS_HISTORY_WEEKS, PROJECTS_MOVES_FLOOR_USD, PROJECTS_MOVES_STALE_MS, PROJECTS_TVL_FLOOR_USD } from '../../constants/projects';
import type { ProjectHistory, ProjectsHistory, ProjectsPeakRow, ProjectsWeekRow } from '../../contracts/projects/history';
import type { ProjectsIndexGap } from '../../contracts/projects/overview';
import type { TvlDay, TvlSpan } from '../../repositories/prisma/project-tvl-day.repository';
import { addDays, eachDay, msOfDay } from '../hype/hype.days';
import type { DirectoryRow } from './projects.overview';

/*
 * What the stored days of the linked projects say: how far each is from its best day, who gains week after week once HYPE's
 * price is taken out, and the whole line of one project. Pure: the reads are in `projects.history.service.ts`.
 */

/** HYPE's price at 00:00 UTC of a day, by day. */
export type HypeAt = ReadonlyMap<string, number>;

/** One read of the table for the Overview, kept in Redis. */
export interface HistoryCopy {
  readAt: number;
  /** The last stored day. */
  to: string;
  spans: TvlSpan[];
  weekDays: string[];
  /** The value of each series at each of `weekDays`. */
  usd: Record<string, Array<number | null>>;
  /** HYPE's price at the same instants. */
  hype: Array<number | null>;
}

/** What a page has of the stored days: the copy, null while none is stored, or `not_read` when the read failed. */
export type StoredDays = HistoryCopy | 'not_read' | null;

/** The ends of the weeks up to a day, that day included, oldest first. */
export const weekDaysTo = (to: string): string[] => Array.from({ length: PROJECTS_HISTORY_WEEKS + 1 }, (_, index) => addDays(to, -7 * (PROJECTS_HISTORY_WEEKS - index)));

/**
 * HYPE at 00:00 UTC of a day is the close of the day before. A close read before its day was over is only the price of that
 * moment, so it is left out.
 */
export function hypeAt(closes: readonly (readonly [string, number])[], readAt: number): HypeAt {
  const prices = new Map<string, number>();
  for (const [day, close] of closes) {
    const next = addDays(day, 1);
    if (close > 0 && msOfDay(next) <= readAt) prices.set(next, close);
  }
  return prices;
}

export function historyCopy(read: { spans: TvlSpan[]; points: Array<TvlDay & { slug: string }>; last: string }, prices: HypeAt, readAt: number): HistoryCopy {
  const weekDays = weekDaysTo(read.last);
  const valueOf = new Map(read.points.map((point) => [`${point.slug}|${point.day}`, point.tvlUsd]));
  return {
    readAt,
    to: read.last,
    spans: read.spans,
    weekDays,
    usd: Object.fromEntries(read.spans.map(({ slug }) => [slug, weekDays.map((day) => valueOf.get(`${slug}|${day}`) ?? null)])),
    hype: weekDays.map((day) => prices.get(day) ?? null),
  };
}

/** The end of the last stored day is 24 to 49 hours before now while the daily reading is on time. */
export const historyStale = (copy: HistoryCopy, now: number): boolean => now - msOfDay(copy.to) > PROJECTS_MOVES_STALE_MS;

/** A change over 7 days, or why there is none. */
export interface WeekChange {
  change7d: number | null;
  change7dGap: ProjectsIndexGap | null;
}

/**
 * The change of each series over the last 7 stored days, in dollars, on Hyperliquid alone: the two ends the weekly list
 * shows, so the two never contradict each other. The index's own ready-made change is not used.
 */
export function weekChanges(stored: StoredDays, now: number): { to: string | null; of: (series: string | null) => WeekChange } {
  const copy = stored === null || stored === 'not_read' || historyStale(stored, now) ? null : stored;
  const none = (change7dGap: ProjectsIndexGap): WeekChange => ({ change7d: null, change7dGap });
  return {
    to: copy?.to ?? null,
    of: (series) => {
      if (stored === 'not_read') return none('not_read');
      const [from, to] = (series === null ? undefined : copy?.usd[series])?.slice(-2) ?? [];
      if (from == null || to == null) return none('not_stored');
      return from < PROJECTS_TVL_FLOOR_USD ? none('small_before') : { change7d: to / from - 1, change7dGap: null };
    },
  };
}

/** The change of a value counted in HYPE. */
function inHypeChange(fromUsd: number | null, toUsd: number | null, fromHype: number | null, toHype: number | null): number | null {
  if (fromUsd === null || toUsd === null || !fromHype || !toHype || fromUsd < PROJECTS_MOVES_FLOOR_USD) return null;
  return toUsd / toHype / (fromUsd / fromHype) - 1;
}

/** The two lists of the Overview. `projects`: the directory row each series is drawn under. */
export function historyData(directory: readonly DirectoryRow[], projects: Record<string, number>, copy: HistoryCopy): ProjectsHistory {
  const rowOf = new Map(directory.map((row) => [row.id, row]));
  const last = copy.weekDays.length - 1;
  const peaks: ProjectsPeakRow[] = [];
  const weeks: ProjectsWeekRow[] = [];
  let underFloor = 0;
  let withoutPoint = 0;
  for (const span of copy.spans) {
    const row = rowOf.get(projects[span.slug]);
    // A series no row of today's directory is drawn under: unlinked since, or folded into another.
    if (!row) continue;
    const usd = copy.usd[span.slug] ?? [];
    const nowUsd = usd[last] ?? null;
    if (nowUsd === null) {
      withoutPoint += 1;
      continue;
    }
    const drawn = { projectId: row.id, title: row.title, logo: row.logo };
    if (span.peakUsd < PROJECTS_MOVES_FLOOR_USD) underFloor += 1;
    else peaks.push({ ...drawn, nowUsd, peakUsd: span.peakUsd, peakDay: span.peakDay, firstDay: span.firstDay, share: nowUsd / span.peakUsd });
    const changes = usd.slice(1).map((value, index) => inHypeChange(usd[index], value, copy.hype[index], copy.hype[index + 1]));
    if (changes.some((change) => change !== null)) weeks.push({ ...drawn, usd, changes });
  }
  peaks.sort((a, b) => b.share - a.share || b.nowUsd - a.nowUsd);
  weeks.sort((a, b) => (b.usd[last] ?? 0) - (a.usd[last] ?? 0));
  return { origin: 'third-party-index', to: copy.to, floorUsd: PROJECTS_MOVES_FLOOR_USD, peaks, underFloor, withoutPoint, weekDays: copy.weekDays, hype: copy.hype, weeks };
}

/** The line of one project, a slot a day from its first stored day to its last. Null without two days. */
export function projectHistoryData(days: readonly TvlDay[], prices: HypeAt): ProjectHistory | null {
  if (days.length < 2) return null;
  const valueOf = new Map(days.map((row) => [row.day, row.tvlUsd]));
  const slots = eachDay(days[0].day, days[days.length - 1].day);
  const tvlUsd = slots.map((day) => valueOf.get(day) ?? null);
  return {
    origin: 'third-party-index',
    days: slots,
    tvlUsd,
    inHype: slots.map((day, index) => {
      const [value, price] = [tvlUsd[index], prices.get(day)];
      return value === null || price === undefined ? null : value / price;
    }),
  };
}

/** The last stored day of a line, for its age. */
export const lastDayMs = (history: ProjectHistory): number => msOfDay(history.days[history.days.length - 1]);
