import {
  HIP4_DAY_MS,
  HIP4_HOUR_MS,
  HIP4_HOURS_MONTH_DAYS,
  HIP4_HOURS_WEEK_DAYS,
  HIP4_STEP_DAY_RATIO,
  HIP4_STEP_DAYS,
  HIP4_STEP_FILLS_OVER_NOTIONAL,
  HIP4_STEP_WEEK_RATIO,
} from '../../constants/hip4';
import type { Hip4ActivityDays, Hip4ActivityHistory, Hip4ActivityHours, Hip4ActivityMeasures, Hip4ActivityStep } from '../../contracts/hip4/activity';
import type { Hip4Bucket } from '../../contracts/hip4/analytics';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { block, blockNeedingAll, missingPart, required } from '../perps/perps.overview';
import { hip4MissingDays, seriesPart } from './hip4.activity';
import type { Hip4SeriesRead } from './hip4.analytics.service';
import { gate } from './hip4.parts';

/*
 * The blocks of `GET /hip4/activity/history`: every complete day with the steps found in it, and the mean of each hour
 * of the day. A step is a day the fills step up without the buy notional following (`hip4Steps`); no mean of fills is
 * taken across one. Pure: no I/O, no clock but the one given.
 */

const measuresOf = ({ fills, buyNotionalUsdc, feesUsdc, users }: Hip4Bucket): Hip4ActivityMeasures => ({ fills, buyNotionalUsdc, feesUsdc, users });

/** The `length` days from `from`, or null when one of them is missing. */
function daysFrom(byDay: ReadonlyMap<number, Hip4Bucket>, from: number, length: number): Hip4Bucket[] | null {
  const days: Hip4Bucket[] = [];
  for (let i = 0; i < length; i += 1) {
    const day = byDay.get(from + i * HIP4_DAY_MS);
    if (!day) return null;
    days.push(day);
  }
  return days;
}

/**
 * The steps of a series of days: the fills at least twice those of the day before, and over the seven days from that day
 * against the seven before, the fills at least doubled and rose at least 1.67 times more than the buy notional. Judged
 * only where all fifteen days are there, so a step is known once its seventh day is complete.
 */
export function hip4Steps(buckets: readonly Hip4Bucket[]): Hip4ActivityStep[] {
  const byDay = new Map(buckets.map((bucket) => [bucket.at, bucket]));
  const steps: Hip4ActivityStep[] = [];
  for (const day of buckets) {
    const before = byDay.get(day.at - HIP4_DAY_MS);
    if (!before || before.fills === 0 || day.fills < HIP4_STEP_DAY_RATIO * before.fills) continue;
    const prior = daysFrom(byDay, day.at - HIP4_STEP_DAYS * HIP4_DAY_MS, HIP4_STEP_DAYS);
    const next = daysFrom(byDay, day.at, HIP4_STEP_DAYS);
    if (!prior || !next) continue;
    // Two windows of the same length: the ratio of their sums is the ratio of their means.
    const rise = (measure: 'fills' | 'buyNotionalUsdc'): number | null => {
      const was = prior.reduce((sum, bucket) => sum + bucket[measure], 0);
      return was > 0 ? next.reduce((sum, bucket) => sum + bucket[measure], 0) / was : null;
    };
    const fills = rise('fills');
    const notional = rise('buyNotionalUsdc');
    if (fills !== null && notional !== null && fills >= HIP4_STEP_WEEK_RATIO && fills >= HIP4_STEP_FILLS_OVER_NOTIONAL * notional) {
      steps.push({ at: day.at, before: measuresOf(before), on: measuresOf(day) });
    }
  }
  return steps;
}

export function hip4Days(buckets: readonly Hip4Bucket[]): Hip4ActivityDays {
  return { points: [...buckets], missingDays: hip4MissingDays(buckets), steps: hip4Steps(buckets) };
}

type Period = Hip4ActivityHours['month'];

/** The days that hold all their 24 hours, by their first instant, their hours in order. */
function wholeDays(hourly: readonly Hip4Bucket[]): Map<number, Hip4Bucket[]> {
  const days = new Map<number, Hip4Bucket[]>();
  for (const bucket of hourly) {
    const day = bucket.at - (bucket.at % HIP4_DAY_MS);
    const hours = days.get(day);
    if (hours) hours.push(bucket);
    else days.set(day, [bucket]);
  }
  for (const [day, hours] of days) {
    if (hours.length !== 24) days.delete(day);
    else hours.sort((a, b) => a.at - b.at);
  }
  return days;
}

const MEASURES = ['fills', 'buyNotionalUsdc', 'feesUsdc', 'users'] as const;

/** The mean, the lowest and the highest of one hour of the day over the days given (at least one). */
function hourOfDay(days: readonly Hip4Bucket[][], hour: number): Period['hours'][number] {
  const stat = (pick: (values: number[]) => number): Hip4ActivityMeasures =>
    Object.fromEntries(MEASURES.map((measure) => [measure, pick(days.map((day) => day[hour][measure]))])) as Hip4ActivityMeasures;
  return {
    hour,
    mean: stat((values) => values.reduce((sum, value) => sum + value, 0) / values.length),
    low: stat((values) => Math.min(...values)),
    high: stat((values) => Math.max(...values)),
  };
}

/**
 * One period: the whole days among the `length` calendar days that end on `lastDay`, none before the latest step (its
 * own day is the first of the new regime). Null when there is none. `leftOut` counts the days of the period that lack
 * an hour.
 */
export function hip4HoursPeriod(days: ReadonlyMap<number, Hip4Bucket[]>, lastDay: number, length: number, stepAt: number | null): { period: Period | null; leftOut: number } {
  const first = lastDay - (length - 1) * HIP4_DAY_MS;
  const start = stepAt === null ? first : Math.max(first, stepAt);
  const used: number[] = [];
  let leftOut = 0;
  for (let day = start; day <= lastDay; day += HIP4_DAY_MS) {
    if (days.has(day)) used.push(day);
    else leftOut += 1;
  }
  if (used.length === 0) return { period: null, leftOut };
  const held = used.map((day) => days.get(day) as Hip4Bucket[]);
  return {
    period: { from: used[0], to: used[used.length - 1], days: used.length, cutAtStep: start > first, hours: Array.from({ length: 24 }, (_, hour) => hourOfDay(held, hour)) },
    leftOut,
  };
}

/**
 * The hours of the day from a series of hours: 28 and 7 days ending on the last day the series has reached the end of.
 * `data` is null when either period holds no whole day.
 */
export function hip4Hours(hourly: readonly Hip4Bucket[], stepAt: number | null): { data: Hip4ActivityHours | null; leftOut: boolean } {
  if (hourly.length === 0) return { data: null, leftOut: false };
  const reached = hourly[hourly.length - 1].at + HIP4_HOUR_MS;
  const lastDay = reached - (reached % HIP4_DAY_MS) - HIP4_DAY_MS;
  const days = wholeDays(hourly);
  const month = hip4HoursPeriod(days, lastDay, HIP4_HOURS_MONTH_DAYS, stepAt);
  const week = hip4HoursPeriod(days, lastDay, HIP4_HOURS_WEEK_DAYS, stepAt);
  return { data: month.period && week.period ? { month: month.period, week: week.period } : null, leftOut: month.leftOut + week.leftOut > 0 };
}

export interface Hip4HistoryInput {
  daily: Hip4SeriesRead;
  hourly: Hip4SeriesRead;
  now: number;
}

/** The answer of `GET /hip4/activity/history`. The hours need the days too: without them no step is known to cut at. */
export function buildHip4ActivityHistory({ daily, hourly, now }: Hip4HistoryInput): Hip4ActivityHistory {
  const dayPart = seriesPart(daily, now);
  const hourPart = seriesPart(hourly, now);
  const days = daily.series && daily.series.buckets.length > 0 ? hip4Days(daily.series.buckets) : null;
  const holes = days && days.missingDays > 0 ? [gate('partial', dayPart.readAt, [HIP4_REASON.ANALYTICS_DAYS_MISSING], ['hypedexer'])] : [];

  const hours = days && hourly.series ? hip4Hours(hourly.series.buckets, days.steps.length > 0 ? days.steps[days.steps.length - 1].at : null) : null;
  const inputs = [dayPart, hourPart, ...(hours && !hours.data ? [missingPart(HIP4_REASON.HOURS_NO_WHOLE_DAY)] : [])];
  const leftOut = hours?.data && hours.leftOut ? [gate('partial', hourPart.readAt, [HIP4_REASON.HOURS_DAYS_LEFT_OUT], ['hypedexer'])] : [];
  return {
    days: block([dayPart], () => required(days), holes),
    hours: blockNeedingAll(inputs, () => required(hours?.data ?? null), leftOut),
  };
}

export function hasHip4ActivityHistoryData(history: Hip4ActivityHistory): boolean {
  return history.days.status !== 'unavailable' || history.hours.status !== 'unavailable';
}
