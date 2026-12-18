import { TRADERS_SERIES_STALE_AFTER_MS, TRADERS_SERIES_WINDOW_HOURS, type TradersSeriesWindow } from '../../constants/traders';
import type { ActivityRequest, TradersActivity } from '../../contracts/traders/activity';
import { TRADERS_REASON } from '../../contracts/traders/status';
import { block, blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { activePart, filePart, rankingPart, vaultsPart, type TradersOverviewInput } from './traders.overview';
import type { ActiveListRead, ActiveRead, FileRead, RankingRead, SeriesRead, VaultsRead } from './traders.reads';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface TradersActivityInput {
  request: ActivityRequest;
  active: ActiveRead | null;
  rankings: TradersOverviewInput['rankings'];
  series: SeriesRead | null;
  list: ActiveListRead | null;
  file: FileRead | null;
  vaults: VaultsRead | null;
  now: number;
}

type Point = { time: number; value: number };

/** The kept samples, in order, one per hour (a second sample of the same hour keeps the later one). */
export function hourly(points: readonly Point[]): Point[] {
  const byHour = new Map<number, number>();
  for (const point of [...points].sort((a, b) => a.time - b.time)) byHour.set(Math.floor(point.time / HOUR) * HOUR, point.value);
  return [...byHour.entries()].map(([time, value]) => ({ time, value }));
}

function seriesPart(series: SeriesRead | null, kept: Point[], now: number): Part {
  if (!series || kept.length === 0) return missingPart(TRADERS_REASON.SERIES_EMPTY);
  const last = kept[kept.length - 1].time;
  // The last sample covers its hour: it is late once its hour plus the limit has passed.
  const stale = now - (last + HOUR) > TRADERS_SERIES_STALE_AFTER_MS;
  return { status: stale ? 'stale' : 'ok', readAt: series.readAt, source: ['liquidterminal', 'hypedexer'], reasons: stale ? [TRADERS_REASON.SERIES_STALE] : [] };
}

/** The hours missing between kept samples, as runs. */
export function gapsOf(points: readonly Point[]): Array<{ from: number; hours: number }> {
  const gaps: Array<{ from: number; hours: number }> = [];
  for (let i = 1; i < points.length; i += 1) {
    const missing = Math.round((points[i].time - points[i - 1].time) / HOUR) - 1;
    if (missing > 0) gaps.push({ from: points[i - 1].time + HOUR, hours: missing });
  }
  return gaps;
}

/** The series of a window ending at the last sample kept. */
export function seriesData(kept: Point[], window: TradersSeriesWindow, now: number) {
  const last = kept[kept.length - 1].time;
  const from = window === 'all' ? kept[0].time : last - (TRADERS_SERIES_WINDOW_HOURS[window] - 1) * HOUR;
  const points = kept.filter((point) => point.time >= from);
  const hourInProgress = last + HOUR > now ? last : null;
  const complete = hourInProgress === null ? points : points.filter((point) => point.time !== hourInProgress);
  const pick = (better: (a: number, b: number) => boolean) => complete.reduce<Point | null>((best, point) => (best === null || better(point.value, best.value) ? point : best), null);
  const first = complete[0] ?? null;
  const end = complete[complete.length - 1] ?? null;
  const gaps = gapsOf(points);
  return {
    window,
    points,
    hourInProgress,
    peak: pick((a, b) => a > b),
    low: pick((a, b) => a < b),
    change: first && end && first !== end ? { from: first, to: end, pct: first.value > 0 ? ((end.value - first.value) / first.value) * 100 : null } : null,
    gaps,
    missingHours: gaps.reduce((sum, gap) => sum + gap.hours, 0),
    keptFrom: kept[0].time,
    keptDays: Math.floor((last - kept[0].time) / DAY),
  };
}

/** The mean of the samples of the complete UTC days (all 24 hours kept, none in progress), per weekday, Monday first. */
export function weekdayData(kept: Point[], hourInProgress: number | null) {
  const days = new Map<number, number[]>();
  for (const point of kept) {
    if (point.time === hourInProgress) continue;
    const day = Math.floor(point.time / DAY) * DAY;
    const list = days.get(day) ?? [];
    list.push(point.value);
    days.set(day, list);
  }
  const sums = Array.from({ length: 7 }, () => ({ days: 0, total: 0, samples: 0 }));
  let complete = 0;
  for (const [day, values] of days) {
    if (values.length !== 24) continue;
    complete += 1;
    const weekday = (new Date(day).getUTCDay() + 6) % 7;
    sums[weekday].days += 1;
    sums[weekday].total += values.reduce((sum, value) => sum + value, 0);
    sums[weekday].samples += values.length;
  }
  return {
    daysComplete: complete,
    days: sums.flatMap((entry, weekday) => (entry.days > 0 ? [{ weekday, days: entry.days, mean: entry.total / entry.samples }] : [])),
  };
}

const share = (part: number | undefined, whole: number | undefined) => (part !== undefined && whole !== undefined && whole > 0 ? part / whole : null);

/** The Activity for the reads given. Pure. */
export function buildTradersActivity(input: TradersActivityInput): TradersActivity {
  const { request, now } = input;
  const kept = input.series ? hourly(input.series.points) : [];
  const series = seriesPart(input.series, kept, now);
  const parts = { active: activePart(input.active), r7: rankingPart(input.rankings['7d'], '7d', now), r30: rankingPart(input.rankings['30d'], '30d', now), rAll: rankingPart(input.rankings.all, 'all', now) };
  const count = (read: RankingRead | null) => (read && read.total !== null ? { count: read.total, rankedAt: read.rankedAt } : null);
  const counts = Object.values(parts);

  const glance = block(counts, () => {
    const traded24h = input.active ? { count: input.active.count, changePct: input.active.changePct, readAt: input.active.readAt } : null;
    const traded7d = count(input.rankings['7d']);
    const traded30d = count(input.rankings['30d']);
    const tradedAll = count(input.rankings.all);
    return {
      traded24h,
      traded7d,
      traded30d,
      tradedAll,
      shares: { dayOfWeek: share(traded24h?.count, traded7d?.count), weekOfMonth: share(traded7d?.count, traded30d?.count), monthOfAll: share(traded30d?.count, tradedAll?.count) },
    };
  });

  const listPart: Part = input.list ? { status: 'ok', readAt: input.list.readAt, source: ['hypedexer'], reasons: [] } : missingPart(TRADERS_REASON.ACTIVE_LIST_NOT_READ);
  const names = input.file?.digest.names;
  const mostActive = blockNeedingAll(
    [listPart],
    () => {
      const list = required(input.list);
      const minutes = list.hours * 60;
      return {
        hours: list.hours,
        rowsRead: list.rows.length,
        rows: list.rows.map((row, index) => ({
          rank: index + 1,
          address: row.user,
          // A name comes from Hyperliquid's ranking file only, named in the block's sources when the file is read.
          name: names?.get(row.user) ?? null,
          vault: input.vaults ? input.vaults.addresses.has(row.user) : null,
          fills: row.fills,
          volume: row.volume,
          markets: row.markets,
          fillsPerMinute: row.fills / minutes,
          lastFill: row.lastFill,
        })),
      };
    },
    [vaultsPart(input.vaults), filePart(input.file, now)]
  );

  const seriesBlock = blockNeedingAll([series], () => seriesData(kept, request.series, now));
  const weekday = blockNeedingAll([series], () => weekdayData(kept, seriesBlock.data?.hourInProgress ?? null));
  return { request, glance, series: seriesBlock, weekday, mostActive };
}

export const hasActivityData = (answer: TradersActivity): boolean => [answer.glance, answer.series, answer.weekday, answer.mostActive].some((block) => block.data !== null);
