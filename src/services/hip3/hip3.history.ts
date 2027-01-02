import { HIP3_HISTORY_ACTIVE_S, HIP3_HISTORY_ALL_MAX_DAYS, HIP3_HISTORY_DAY_END_HOUR, HIP3_HISTORY_RANGES, HIP3_HISTORY_STALE_AFTER_PERIODS, HIP3_HISTORY_TREND_DAYS, HIP3_DEX_MAX } from '../../constants/hip3';
import type { Hip3Digest } from '../../contracts/hip3/digest';
import type {
  Hip3DexHistoryData,
  Hip3HistoryData,
  Hip3HistoryDexSeries,
  Hip3HistoryFigures,
  Hip3HistoryRange,
  Hip3HistorySeries,
  Hip3HistoryView,
} from '../../contracts/hip3/history';
import { HIP3_REASON } from '../../contracts/hip3/status';
import type { Block } from '../../contracts/perps/overview';
import type { DexHourSums } from '../../repositories/prisma/perp-market-hourly.repository';
import { DAY_MS, HOUR_MS, utcDay } from '../perps/perps.history';
import { cents } from '../perps/perps.oi-history';
import { missingRanges } from '../perps/perps.market-hourly';
import { block, missingPart, ownCopyPart, type Part } from '../perps/perps.overview';

/*
 * The history of the HIP-3 section, without any I/O: the rows `PerpMarketHourlyRepository.readDexDays` gives in, the
 * view the scheduler keeps and the answers' series out. The rules that make it honest (what a day stands for, what is
 * missing, what is incomplete) are written in `src/contracts/hip3/history.ts` and pinned by tests.
 */

/** A view computed longer ago than this (ms) is `stale`: the database has not answered for two periods. */
export const HISTORY_STALE_AFTER_MS = HIP3_HISTORY_STALE_AFTER_PERIODS * HIP3_HISTORY_ACTIVE_S * 1000;

/** The UTC midnight (epoch ms) of the day that holds `ms`. */
export const utcDayStart = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;

/** The epoch ms of a `YYYY-MM-DD` day. */
const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);

/**
 * The days a range reaches at `nowMs`: its first day and the day in progress (both UTC midnights, epoch ms). A fixed
 * range is that many complete days before today; `all` starts at the day of the table's first HIP-3 row (`firstHourMs`,
 * null for an empty table: then only today) and never reaches further back than the table keeps.
 */
export function historyWindow(range: Hip3HistoryRange, nowMs: number, firstHourMs: number | null): { fromDay: number; toDay: number } {
  const toDay = utcDayStart(nowMs);
  if (range !== 'all') return { fromDay: toDay - HIP3_HISTORY_RANGES[range] * DAY_MS, toDay };
  const tableStart = firstHourMs === null ? toDay : utcDayStart(firstHourMs);
  return { fromDay: Math.max(tableStart, toDay - HIP3_HISTORY_ALL_MAX_DAYS * DAY_MS), toDay };
}

/**
 * The view of a range from the rows of the table: for each DEX, one figure per day. A complete day is read at its
 * 23:00 row and nothing else (a day with no such row is `null`); the day in progress is read at the latest hour of it
 * that has any HIP-3 row, for every DEX at that same hour. A row with no open interest and no volume (the funding loop
 * creates one for an hour the sampler missed) is no figure. A DEX with no figure on any day is not in the view.
 */
export function buildHistoryView(range: Hip3HistoryRange, nowMs: number, firstHourMs: number | null, rows: readonly DexHourSums[]): Hip3HistoryView {
  const { fromDay, toDay } = historyWindow(range, nowMs, firstHourMs);
  const days: string[] = [];
  for (let day = fromDay; day <= toDay; day += DAY_MS) days.push(utcDay(day));
  const indexOf = new Map(days.map((day, index) => [dayMs(day), index]));
  const todayIndex = days.length - 1;

  const withFigure = rows.filter((row) => Math.max(row.oiMarkets, row.volumeMarkets) > 0);
  const todayHours = withFigure.filter((row) => utcDayStart(row.hourMs) === toDay).map((row) => row.hourMs);
  const todayAsOfMs = todayHours.length === 0 ? null : Math.max(...todayHours);

  const byDex = new Map<string, Hip3HistoryView['series'][number]>();
  for (const row of withFigure) {
    const start = utcDayStart(row.hourMs);
    const index = indexOf.get(start);
    if (index === undefined) continue;
    const stands = index === todayIndex ? row.hourMs === todayAsOfMs : row.hourMs === start + HIP3_HISTORY_DAY_END_HOUR * HOUR_MS;
    if (!stands) continue;
    let entry = byDex.get(row.dex);
    if (!entry) {
      entry = { dex: row.dex, volumeUsd: days.map(() => null), oiUsd: days.map(() => null), markets: days.map(() => null) };
      byDex.set(row.dex, entry);
    }
    entry.volumeUsd[index] = cents(row.volume24hUsd);
    entry.oiUsd[index] = cents(row.oiUsd);
    entry.markets[index] = Math.max(row.oiMarkets, row.volumeMarkets);
  }
  return {
    range,
    nowMs,
    days,
    tableFirstDay: firstHourMs === null ? null : utcDay(firstHourMs),
    todayAsOfMs,
    series: [...byDex.values()].sort((a, b) => a.dex.localeCompare(b.dex)).slice(0, HIP3_DEX_MAX),
  };
}

/** A DEX as the answer lists it: its code in the spelling of the registry, its status and its live markets now. */
export interface HistoryDexInfo {
  dex: string;
  status: 'active' | 'halted' | null;
  marketsLive: number | null;
}

/**
 * The DEX an answer lists, in order: those of the digest (the active ones by volume, then the halted ones by code),
 * then those the table holds rows of that the digest does not know (a spelling or a DEX the universe dropped), then
 * `extra` codes (the registry's, for a DEX with no market yet). A code is listed once, in the spelling of its first
 * source; at most `HIP3_DEX_MAX`.
 */
export function historyDexInfos(digest: Hip3Digest | null, view: Hip3HistoryView, extra: readonly string[] = []): HistoryDexInfo[] {
  const infos = new Map<string, HistoryDexInfo>();
  const add = (info: HistoryDexInfo): void => {
    const key = info.dex.toLowerCase();
    if (!infos.has(key) && infos.size < HIP3_DEX_MAX) infos.set(key, info);
  };
  for (const entry of digest?.dexes ?? []) add({ dex: entry.dex, status: entry.status, marketsLive: entry.markets.live });
  for (const entry of view.series) add({ dex: entry.dex, status: null, marketsLive: null });
  for (const code of extra) add({ dex: code, status: null, marketsLive: null });
  return [...infos.values()];
}

const sum = (values: ReadonlyArray<number | null>): number | null => {
  const present = values.filter((value): value is number => value !== null);
  return present.length === 0 ? null : cents(present.reduce((total, value) => total + value, 0));
};

/**
 * The headline figures over the COMPLETE days (all but the last of `days`, which is the day in progress). A day with no
 * figure is out of every total and mean. The last 7 against the 7 before needs all 14 of those complete days to have a
 * volume, and the earlier 7 to add up to more than 0: a comparison over fewer days would be a different comparison.
 */
function figuresOf(days: readonly string[], volumeUsd: ReadonlyArray<number | null>, oiUsd: ReadonlyArray<number | null>): Hip3HistoryFigures {
  const complete = Math.max(days.length - 1, 0);
  const presentVolumes = volumeUsd.slice(0, complete).filter((value): value is number => value !== null);
  const totalUsd = sum(presentVolumes);
  const volume = lastAndPeak(days, volumeUsd, complete);
  const oi = lastAndPeak(days, oiUsd, complete);
  const traded = volumeUsd.slice(0, complete).flatMap((value, index) => (value !== null && value > 0 ? [index] : []));

  let last7VsPrev7: number | null = null;
  const week = HIP3_HISTORY_TREND_DAYS;
  if (complete >= 2 * week) {
    const lastSeven = volumeUsd.slice(complete - week, complete);
    const prevSeven = volumeUsd.slice(complete - 2 * week, complete - week);
    const lastTotal = lastSeven.every((value) => value !== null) ? sum(lastSeven) : null;
    const prevTotal = prevSeven.every((value) => value !== null) ? sum(prevSeven) : null;
    if (lastTotal !== null && prevTotal !== null && prevTotal > 0) last7VsPrev7 = lastTotal / prevTotal - 1;
  }
  return {
    volume: {
      totalUsd,
      dailyMeanUsd: totalUsd === null ? null : cents(totalUsd / presentVolumes.length),
      daysInRange: complete,
      daysPresent: presentVolumes.length,
      lastDay: volume.last === null ? null : { day: volume.last.day, volumeUsd: volume.last.value },
      peakDay: volume.peak === null ? null : { day: volume.peak.day, volumeUsd: volume.peak.value },
      last7VsPrev7,
      lastTradedDay: traded.length === 0 ? null : days[traded[traded.length - 1]],
      daysWithVolume: traded.length,
    },
    openInterest: {
      lastDay: oi.last === null ? null : { day: oi.last.day, oiUsd: oi.last.value },
      peakDay: oi.peak === null ? null : { day: oi.peak.day, oiUsd: oi.peak.value },
    },
  };
}

/** The latest of the first `complete` days that has a figure, and the one with the largest (the earlier on a tie). */
function lastAndPeak(days: readonly string[], values: ReadonlyArray<number | null>, complete: number): { last: { day: string; value: number } | null; peak: { day: string; value: number } | null } {
  let last: { day: string; value: number } | null = null;
  let peak: { day: string; value: number } | null = null;
  for (let index = 0; index < complete; index++) {
    const value = values[index];
    if (value === null || value === undefined) continue;
    last = { day: days[index], value };
    if (peak === null || value > peak.value) peak = last;
  }
  return { last, peak };
}

/**
 * A series from aligned arrays: its coverage (first and last day with a figure, and the complete days after the first
 * that have none) and its figures. `endsAtLastRow`: the days after the last row are not counted as missing (a halted
 * DEX has no row once it halts: that is not a gap of the record); every other series is checked up to yesterday.
 */
function seriesOf(days: readonly string[], volumeUsd: Array<number | null>, oiUsd: Array<number | null>, markets: Array<number | null>, endsAtLastRow = false): Hip3HistorySeries {
  const has = (index: number): boolean => (markets[index] ?? null) !== null || (volumeUsd[index] ?? null) !== null || (oiUsd[index] ?? null) !== null;
  const present = days.flatMap((_, index) => (has(index) ? [index] : []));
  if (present.length === 0) {
    return { volumeUsd: [], oiUsd: [], markets: [], coverage: { firstDay: null, lastDay: null, present: 0, missing: 0 }, figures: figuresOf([], [], []), reason: HIP3_REASON.HISTORY_DEX_NO_ROWS };
  }
  const first = present[0];
  const checkedTo = endsAtLastRow ? Math.min(days.length - 2, present[present.length - 1]) : days.length - 2;
  const missing = checkedTo < first ? 0 : missingRanges(present.map((index) => dayMs(days[index])), dayMs(days[first]), dayMs(days[checkedTo]), DAY_MS).reduce((total, run) => total + (run.toMs - run.fromMs) / DAY_MS + 1, 0);
  return {
    volumeUsd,
    oiUsd,
    markets,
    coverage: { firstDay: days[first], lastDay: days[present[present.length - 1]], present: present.length, missing },
    figures: figuresOf(days, volumeUsd, oiUsd),
    reason: null,
  };
}

/** The series of a DEX: the view's arrays when the table has rows of it (the spelling of the code does not matter), else an empty series with its reason. */
function dexSeries(view: Hip3HistoryView, info: HistoryDexInfo): Hip3HistoryDexSeries {
  const entry = view.series.find((candidate) => candidate.dex.toLowerCase() === info.dex.toLowerCase());
  const series = entry ? seriesOf(view.days, entry.volumeUsd, entry.oiUsd, entry.markets, info.status === 'halted') : seriesOf(view.days, [], [], []);
  return { dex: info.dex, status: info.status, marketsLive: info.marketsLive, ...series };
}

/** The base of every answer: the range, how a day is read, the days and the one in progress. `missingDays` are the complete days after the first with no row for any DEX: gaps in the record. */
function baseOf(view: Hip3HistoryView, total: Hip3HistorySeries) {
  return {
    range: view.range,
    definition: { day: 'utc', standingHour: HIP3_HISTORY_DAY_END_HOUR, volume: 'rolling-24h-at-day-end', openInterest: 'at-day-end' } as const,
    days: view.days,
    incomplete: view.days.length === 0 ? null : { day: view.days[view.days.length - 1], asOfMs: view.todayAsOfMs },
    coverage: { tableFirstDay: view.tableFirstDay, missingDays: total.coverage.missing },
  };
}

/** The history of the section: the sum of the listed DEX day by day, and each DEX. */
export function buildHistoryData(view: Hip3HistoryView, infos: readonly HistoryDexInfo[]): Hip3HistoryData {
  const dexes = infos.map((info) => dexSeries(view, info));
  const filled = dexes.filter((entry) => entry.coverage.present > 0);
  const column = (pick: (entry: Hip3HistoryDexSeries) => ReadonlyArray<number | null>): Array<number | null> =>
    filled.length === 0 ? [] : view.days.map((_, index) => sum(filled.map((entry) => pick(entry)[index])));
  const total = seriesOf(
    view.days,
    column((entry) => entry.volumeUsd),
    column((entry) => entry.oiUsd),
    column((entry) => entry.markets)
  );
  return { ...baseOf(view, total), total, dexes };
}

/**
 * The history of one DEX: a slice of the same view. The record's gaps (`missingDays`) are those of the whole table,
 * never of this DEX alone, because a halted DEX has no row after it halted, which is not a gap.
 */
export function buildDexHistoryData(view: Hip3HistoryView, info: HistoryDexInfo, infos: readonly HistoryDexInfo[]): Hip3DexHistoryData {
  const section = buildHistoryData(view, infos);
  return { ...baseOf(view, section.total), series: dexSeries(view, info) };
}

/** What a reader gets of a view: its value (null when it does not match its shape) and when the scheduler computed it. */
export interface HistoryCopy {
  view: Hip3HistoryView;
  computedAt: number;
}

/** The block of the copy's own status: no copy, nothing in it, or `stale` past two periods. The reasons that the figures carry gaps come with it. */
function copyBlock<T>(copy: HistoryCopy | null, enabled: boolean, now: number, data: (copy: HistoryCopy) => T, optional: (copy: HistoryCopy) => Part[]): Block<T> {
  if (!enabled) return { status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.HISTORY_OFF], data: null };
  const part = ownCopyPart(copy ? { readAtMs: copy.computedAt, empty: copy.view.series.length === 0 } : null, now, HISTORY_STALE_AFTER_MS, {
    missing: HIP3_REASON.HISTORY_NO_COPY,
    empty: HIP3_REASON.HISTORY_NO_ROWS,
    stale: HIP3_REASON.HISTORY_STALE,
  });
  return block([part], () => data(copy as HistoryCopy), copy ? optional(copy) : []);
}

/** The reasons a view's figures are not whole: the table starts inside the range, or complete days have no row at all. */
function coverageParts(copy: HistoryCopy, missingDays: number): Part[] {
  const parts: Part[] = [];
  if (copy.view.tableFirstDay !== null && copy.view.days.length > 0 && copy.view.tableFirstDay > copy.view.days[0]) parts.push(missingPart(HIP3_REASON.HISTORY_SINCE));
  if (missingDays > 0) parts.push(missingPart(HIP3_REASON.HISTORY_GAPS));
  return parts;
}

/** The `history` block of the Overview and of `GET /hip3/history`. */
export function historyBlock(copy: HistoryCopy | null, infos: (view: Hip3HistoryView) => HistoryDexInfo[], enabled: boolean, now: number): Block<Hip3HistoryData> {
  let built: Hip3HistoryData | null = null;
  const data = (current: HistoryCopy): Hip3HistoryData => (built ??= buildHistoryData(current.view, infos(current.view)));
  return copyBlock(copy, enabled, now, data, (current) => coverageParts(current, data(current).coverage.missingDays));
}

/**
 * The block of one DEX's history. A DEX with no row in the range is `partial` with its reason and an empty series, a
 * table with nothing for any DEX is `unavailable`.
 */
export function dexHistoryBlock(copy: HistoryCopy | null, info: HistoryDexInfo, infos: (view: Hip3HistoryView) => HistoryDexInfo[], enabled: boolean, now: number): Block<Hip3DexHistoryData> {
  let built: Hip3DexHistoryData | null = null;
  const data = (current: HistoryCopy): Hip3DexHistoryData => (built ??= buildDexHistoryData(current.view, info, infos(current.view)));
  return copyBlock(copy, enabled, now, data, (current) => [
    ...coverageParts(current, data(current).coverage.missingDays),
    ...(data(current).series.reason === HIP3_REASON.HISTORY_DEX_NO_ROWS ? [missingPart(HIP3_REASON.HISTORY_DEX_NO_ROWS)] : []),
  ]);
}

/**
 * The sparkline of a DEX on the Overview: its daily volume over the complete days of the range, oldest first; null
 * when the history has no row of it (a line of nulls would draw nothing and say nothing).
 */
export function sparkOf(data: Hip3HistoryData | null, dex: string): Array<number | null> | null {
  const series = data?.dexes.find((entry) => entry.dex.toLowerCase() === dex.toLowerCase());
  if (!data || !series || series.reason !== null) return null;
  return series.volumeUsd.slice(0, data.days.length - 1);
}
