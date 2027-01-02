import {
  BUILDER_CODES_FEE_LIMITS_BP,
  BUILDER_CODES_TRENDS_MEDIAN_DAYS,
  BUILDER_CODES_TRENDS_READ_SHARE,
  BUILDER_CODES_TRENDS_STALE_AFTER_MS,
  BUILDER_CODES_TRENDS_WEEKS,
  type BuilderCodesTrendsRange,
} from '../../constants/builder-codes';
import type { Reasoned } from '../../contracts/builder-codes/rows';
import { BUILDER_CODES_REASON } from '../../contracts/builder-codes/status';
import type {
  BuilderCodesActive,
  BuilderCodesConcentrationDaily,
  BuilderCodesCoverage,
  BuilderCodesDailyFees,
  BuilderCodesPairs,
  BuilderCodesRates,
  BuilderCodesRecent,
  BuilderCodesTrends,
  BuilderCodesWeek,
  BuilderCodesWeeks,
} from '../../contracts/builder-codes/trends';
import type { BuilderHistoryRead, DayTotals } from '../../repositories/prisma/builder-daily.repository';
import { addDays, lastClosedDay, parseDay } from '../builders/builder-growth.util';
import { block, unavailableBecause, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import type { Stamped, StatsAll } from './builder-codes.inputs';
import { changeOf, given, inputPart, nameOf, STATS_REASONS, withheldBecause } from './builder-codes.rows';

/*
 * The blocks of `GET /builder-codes/trends`, from one read of the daily table and the totals of the data indexer. Pure:
 * no I/O, no clock but the one given. The daily blocks never invent a day: a day with no reading is `null` in every
 * series, and the rule that decides a day was read is written once (`readDays`).
 */

export interface BuilderCodesTrendsInput {
  range: BuilderCodesTrendsRange;
  history: BuilderHistoryRead | null;
  stats: Stamped<StatsAll> | null;
  withheld: ReadonlySet<string>;
  now: number;
}

/** The days between two days, both included (empty when the first is after the second). */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * The days that count as read (Q248): a day with rows whose total is at least 5 % of the median of the (up to) 60 read
 * days before it. With no read day before it, a day with a positive total is read. A day with no row, or with a total
 * under the rule, is missing: a file can be late, or the day can be read again.
 */
export function readDays<T extends Pick<DayTotals, 'day' | 'fees'> & Partial<Pick<DayTotals, 'rows'>>>(totals: readonly T[], end: string): Map<string, T> {
  const byDay = new Map(totals.map((row) => [row.day, row]));
  const read = new Map<string, T>();
  if (totals.length === 0) return read;
  const recent: number[] = [];
  for (const day of daysBetween(totals[0].day, end)) {
    const row = byDay.get(day);
    if (!row || row.rows === 0) continue;
    const counts = recent.length === 0 ? row.fees > 0 : row.fees >= BUILDER_CODES_TRENDS_READ_SHARE * median(recent);
    if (!counts) continue;
    read.set(day, row);
    recent.push(row.fees);
    if (recent.length > BUILDER_CODES_TRENDS_MEDIAN_DAYS) recent.shift();
  }
  return read;
}

const HISTORY_SOURCE = ['hyperliquid', 'liquidterminal'] as const;

function historyPart(history: BuilderHistoryRead | null, now: number): Part {
  if (!history) return { status: 'unavailable', readAt: null, source: [], reasons: [BUILDER_CODES_REASON.HISTORY_NOT_READ] };
  const status = ageStatus(history.readAt, now, BUILDER_CODES_TRENDS_STALE_AFTER_MS);
  return { status, readAt: history.readAt, source: [...HISTORY_SOURCE], reasons: status === 'stale' ? [BUILDER_CODES_REASON.HISTORY_STALE] : [] };
}

/** The slots of the range and what each says. */
interface Slots {
  days: string[];
  read: Array<DayTotals | null>;
}

function slotsOf(history: BuilderHistoryRead, read: Map<string, DayTotals>): Slots {
  const days = daysBetween(history.start as string, history.end);
  return { days, read: days.map((day) => read.get(day) ?? null) };
}

const perDay = (slots: Slots, value: (row: DayTotals) => number): Array<number | null> => slots.read.map((row) => (row ? value(row) : null));

function coverageData(input: BuilderCodesTrendsInput, history: BuilderHistoryRead, slots: Slots): BuilderCodesCoverage {
  const missing = slots.days.filter((_, index) => slots.read[index] === null);
  let lastRead: string | null = null;
  for (let index = slots.days.length - 1; index >= 0 && lastRead === null; index--) if (slots.read[index] !== null) lastRead = slots.days[index];
  return {
    range: input.range,
    firstDay: slots.days[0],
    lastReadDay: lastRead,
    daysInRange: slots.days.length,
    daysRead: slots.days.length - missing.length,
    missingDays: missing,
    tracked: history.tracked,
    behind: behindOf(history, slots, lastRead),
  };
}

const buildersIn = (groups: BuilderHistoryRead['behind']): number => groups.reduce((sum, group) => sum + group.builders, 0);
/** The builders without the file of `day`: never read, or read to a day before it. */
const without = (history: BuilderHistoryRead, day: string) => history.behind.filter(({ readTo }) => readTo === null || readTo < day);

/** The tracked builders whose files stop before the last day read: that day's sums, and some before it, are without them. */
function behindOf(history: BuilderHistoryRead, slots: Slots, lastRead: string | null): BuilderCodesCoverage['behind'] {
  const late = lastRead === null ? [] : without(history, lastRead);
  if (late.length === 0) return null;
  const firstMissing = ({ readTo }: { readTo: string | null }) => (readTo === null || readTo < slots.days[0] ? slots.days[0] : addDays(readTo, 1));
  const from = late.map(firstMissing).sort()[0];
  return { builders: buildersIn(late), from, sinceFrom: buildersIn(late.filter((group) => firstMissing(group) === from)) };
}

function feesData(input: BuilderCodesTrendsInput, history: BuilderHistoryRead, slots: Slots): BuilderCodesDailyFees {
  const cells = new Map(history.cells.map((cell) => [`${cell.bid}|${cell.day}`, cell.fees]));
  // Past the last file read for a builder, no row is not a zero.
  const seriesOf = (bid: number, readTo: string | null = null): Array<number | null> =>
    slots.days.map((day, index) => (slots.read[index] ? (cells.get(`${bid}|${day}`) ?? (readTo !== null && day > readTo ? null : 0)) : null));
  const sumOf = (series: ReadonlyArray<number | null>) => series.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const builders = history.largest.map((entry) => {
    const fees = seriesOf(entry.id, entry.readTo);
    return { address: entry.address, name: nameOf(entry.name, input.withheld), total: sumOf(fees), fees };
  });
  const others = seriesOf(-1);
  return {
    days: slots.days,
    builders,
    others: { count: Math.max(0, history.buildersInRange - history.largest.length), total: sumOf(others), fees: others },
    total: perDay(slots, (row) => row.fees),
  };
}

const pairsData = (slots: Slots): BuilderCodesPairs => ({ days: slots.days, pairs: perDay(slots, (row) => row.pairs), newPairs: perDay(slots, (row) => row.newPairs) });
const activeData = (slots: Slots): BuilderCodesActive => ({ days: slots.days, active: perDay(slots, (row) => row.active) });

function concentrationData(slots: Slots): BuilderCodesConcentrationDaily {
  const share = (pick: (row: DayTotals) => number) => perDay(slots, (row) => (row.fees > 0 ? pick(row) / row.fees : 0));
  return { days: slots.days, top1: share((row) => row.top1), top5: share((row) => row.top5), top10: share((row) => row.top10) };
}

/** Basis points to four decimals: a flat rate reads the same every day in spite of the cents rounded in the table. */
const basisPoints = (fees: number, volume: number): number => Math.round((fees / volume) * 1e8) / 1e4;

function ratesData(input: BuilderCodesTrendsInput, history: BuilderHistoryRead, read: Map<string, DayTotals>): BuilderCodesRates {
  const { start, largest, cells } = history.rates;
  const days = daysBetween(start, history.end);
  const cellOf = new Map(cells.map((cell) => [`${cell.bid}|${cell.day}`, cell]));
  const builders = largest.flatMap((entry) => {
    const rows = days.map((day) => {
      const cell = read.has(day) ? cellOf.get(`${entry.id}|${day}`) : undefined;
      return cell && cell.volume > 0 ? cell : null;
    });
    const traded = rows.filter((cell) => cell !== null);
    if (traded.length === 0) return [];
    const fees = traded.reduce((sum, cell) => sum + cell.fees, 0);
    const volume = traded.reduce((sum, cell) => sum + cell.volume, 0);
    return [{
      address: entry.address,
      name: nameOf(entry.name, input.withheld),
      fees,
      volume,
      averageBp: basisPoints(fees, volume),
      medianBp: median(traded.map((cell) => basisPoints(cell.fees, cell.volume))),
      bp: rows.map((cell) => (cell ? basisPoints(cell.fees, cell.volume) : null)),
    }];
  });
  return { days, builders, limitsBp: { ...BUILDER_CODES_FEE_LIMITS_BP } };
}

/** The Monday of the week a day is in (UTC). */
export function mondayOf(day: string): string {
  const weekday = parseDay(day).getUTCDay();
  return addDays(day, -((weekday + 6) % 7));
}

/**
 * Why a week has no figure, or null when it is whole. A week is in progress until its Sunday has closed (`closed`, the
 * last closed UTC day); once it is over, its last files can still be one to three days away (`end`, the last day shown).
 */
function weekGap(week: { end: string; daysRead: number; daysOut: number; buildersMissing: number }, closed: string) {
  if (week.daysRead < week.daysOut) return BUILDER_CODES_REASON.WEEK_PARTIAL;
  if (week.daysRead < 7) return week.end > closed ? BUILDER_CODES_REASON.WEEK_RUNNING : BUILDER_CODES_REASON.WEEK_LATE;
  return week.buildersMissing > 0 ? BUILDER_CODES_REASON.WEEK_BUILDERS_MISSING : null;
}

function weeksData(history: BuilderHistoryRead, read: Map<string, DayTotals>, now: number): BuilderCodesWeeks {
  const closed = lastClosedDay(new Date(now));
  const monday = mondayOf(history.end);
  const raw = Array.from({ length: BUILDER_CODES_TRENDS_WEEKS + 1 }, (_, index) => {
    const start = addDays(monday, -7 * index);
    const end = addDays(start, 6);
    const days = daysBetween(start, end).map((day) => read.get(day)).filter((row) => row !== undefined);
    const last = days[days.length - 1] as DayTotals | undefined;
    const week = {
      start,
      end,
      daysRead: days.length,
      daysOut: daysBetween(start, end < history.end ? end : history.end).length,
      buildersMissing: last ? buildersIn(without(history, last.day)) : 0,
      fees: days.reduce((sum, row) => sum + row.fees, 0),
      pairs: days.reduce((sum, row) => sum + row.pairs, 0),
    };
    return { ...week, gap: weekGap(week, closed) };
  });
  const rows = raw.slice(0, BUILDER_CODES_TRENDS_WEEKS).map((week, index): BuilderCodesWeek => {
    const before = raw[index + 1];
    const ofWeek = (figure: Reasoned): Reasoned => (week.gap === null ? figure : withheldBecause(week.gap));
    const change = before.gap !== null ? withheldBecause(BUILDER_CODES_REASON.PREVIOUS_WEEK_PARTIAL) : before.fees <= 0 ? withheldBecause(BUILDER_CODES_REASON.NO_PREVIOUS_PERIOD) : given(week.fees / before.fees - 1);
    return {
      start: week.start,
      end: week.end,
      daysRead: week.daysRead,
      daysDue: week.end > closed ? week.daysOut : 7,
      buildersMissing: week.buildersMissing,
      complete: week.gap === null,
      builderFees: ofWeek(given(week.fees)),
      pairsPerDay: ofWeek(given(week.pairs / 7)),
      change: ofWeek(change),
    };
  });
  const running = raw.slice(0, BUILDER_CODES_TRENDS_WEEKS).filter((week) => week.gap === BUILDER_CODES_REASON.WEEK_RUNNING).length;
  const complete = rows.filter((row) => row.complete).length;
  return { rows, complete, partial: rows.length - complete - running };
}

function recentData(stats: StatsAll): BuilderCodesRecent {
  const row = (window: '24h' | '7d' | '30d') => {
    const entry = stats[window];
    // The previous week the data source returns is not verified (the Overview withholds it too): no previous figure, no change.
    if (window === '7d') return { window, builderFees: entry.current.totalBuilderFees, previous: null, change: withheldBecause(BUILDER_CODES_REASON.PREVIOUS_WEEK_UNVERIFIED) };
    return { window, builderFees: entry.current.totalBuilderFees, previous: entry.previous?.totalBuilderFees ?? null, change: changeOf(entry.variations?.totalBuilderFeesPct) };
  };
  return { rows: [row('24h'), row('7d'), row('30d')] };
}

/** The Trends answer. Daily blocks stand on the table alone; `recent` stands on the data indexer's totals alone. */
export function buildBuilderCodesTrends(input: BuilderCodesTrendsInput): BuilderCodesTrends {
  const { history, now } = input;
  const part = historyPart(history, now);
  const stats = inputPart(input.stats, now, STATS_REASONS);
  const empty = history !== null && history.firstDay === null;
  const readMap = history && !empty ? readDays(history.days, history.end) : new Map<string, DayTotals>();
  const slots = history && !empty ? slotsOf(history, readMap) : null;
  const daily = <T>(data: (h: BuilderHistoryRead, s: Slots) => T) => {
    if (empty) return unavailableBecause<T>(BUILDER_CODES_REASON.HISTORY_EMPTY);
    return block([part], () => data(history as BuilderHistoryRead, slots as Slots));
  };
  return {
    asOf: { historyAt: history?.readAt ?? null, statsAt: input.stats?.readAt ?? null },
    coverage: daily((h, s) => coverageData(input, h, s)),
    fees: daily((h, s) => feesData(input, h, s)),
    pairs: daily((_, s) => pairsData(s)),
    active: daily((_, s) => activeData(s)),
    concentration: daily((_, s) => concentrationData(s)),
    rates: daily((h) => ratesData(input, h, readMap)),
    weeks: daily((h) => weeksData(h, readMap, now)),
    recent: input.stats ? block([stats], () => recentData((input.stats as Stamped<StatsAll>).value)) : unavailableBecause(BUILDER_CODES_REASON.STATS_NOT_READ),
  };
}

export const hasTrendsData = (answer: BuilderCodesTrends): boolean => [answer.coverage, answer.fees, answer.pairs, answer.active, answer.concentration, answer.rates, answer.weeks, answer.recent].some((entry) => entry.status !== 'unavailable');

