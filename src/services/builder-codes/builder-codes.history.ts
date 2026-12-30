import {
  BUILDER_CODES_HISTORY_BEHIND_DAYS,
  BUILDER_CODES_HISTORY_BEST_DAYS,
  BUILDER_CODES_HISTORY_DAYS,
  BUILDER_CODES_HISTORY_MIN_READ_DAYS,
  BUILDER_CODES_HISTORY_RECENT_DAYS,
  BUILDER_CODES_TRENDS_STALE_AFTER_MS,
} from '../../constants/builder-codes';
import type { BuilderCodesHistory, BuilderCodesHistoryChange } from '../../contracts/builder-codes/builder';
import { BUILDER_CODES_REASON } from '../../contracts/builder-codes/status';
import type { Block } from '../../contracts/perps/overview';
import type { BuilderOwnDays } from '../../repositories/prisma/builder-daily.repository';
import { addDays, daysBetween } from '../builders/builder-growth.util';
import { block, unavailableBecause } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import { readDays } from './builder-codes.trends';

/*
 * "Is this app growing, or was it one good week?": the daily fees and users of one builder, from our copy of the daily
 * files. Pure. A day is a figure only when this builder's file of that day was asked for after the day was published; a day
 * still to come is null, never 0.
 */

const { HISTORY_NOT_READ, HISTORY_STALE, HISTORY_EMPTY, HISTORY_BEHIND, NOT_TRACKED } = BUILDER_CODES_REASON;

type Series = ReadonlyArray<number | null>;

const readOnly = (values: Series): number[] => values.filter((value): value is number => value !== null);

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The median day of a stretch, or null when under half of its days were read. */
const medianDay = (values: Series, days: number): number | null => {
  const read = readOnly(values);
  return read.length * 2 > days ? median(read) : null;
};

/** The last days read against those before them. `values` ends on the last day read. */
function changeOver(values: Series): BuilderCodesHistoryChange {
  const recentDays = BUILDER_CODES_HISTORY_RECENT_DAYS;
  const recent = medianDay(values.slice(-recentDays), recentDays);
  const before = medianDay(values.slice(0, -recentDays), BUILDER_CODES_HISTORY_DAYS - recentDays);
  return { recent, before, change: recent !== null && before !== null && before > 0 ? recent / before - 1 : null };
}

/** The days in a row that made the most fees, and their part of the whole window. Null on a history too short to say it. */
function bestDays(days: readonly string[], fees: Series): BuilderCodesHistory['best'] {
  const read = readOnly(fees);
  const total = read.reduce((sum, value) => sum + value, 0);
  if (read.length < BUILDER_CODES_HISTORY_MIN_READ_DAYS || total <= 0) return null;
  let best: { at: number; fees: number } | null = null;
  for (let at = 0; at + BUILDER_CODES_HISTORY_BEST_DAYS <= fees.length; at += 1) {
    const run = readOnly(fees.slice(at, at + BUILDER_CODES_HISTORY_BEST_DAYS));
    if (run.length < BUILDER_CODES_HISTORY_BEST_DAYS) continue;
    const sum = run.reduce((all, value) => all + value, 0);
    if (best === null || sum > best.fees) best = { at, fees: sum };
  }
  if (!best) return null;
  return { from: days[best.at], to: days[best.at + BUILDER_CODES_HISTORY_BEST_DAYS - 1], fees: best.fees, share: best.fees / total, evenShare: BUILDER_CODES_HISTORY_BEST_DAYS / read.length };
}

const monthEnd = (month: string): string => {
  const [year, index] = month.split('-').map(Number);
  return new Date(Date.UTC(year, index, 0)).toISOString().slice(0, 10);
};

/**
 * Its fees month by month since its first day. `days` counts the days of the month the builder was there and the table could
 * have (from its first day to its cursor), `daysRead` those read: a month with fewer read than expected is short, not low. A
 * month is `whole` when it is over, began before or on its first day of life and every day was read.
 */
function monthRows(read: BuilderOwnDays & { cursor: string; firstDay: string }): BuilderCodesHistory['months'] {
  const fees = new Map(read.months.map((row) => [row.month, row.fees]));
  const daysRead = new Map(read.monthDays.map((row) => [row.month, row.days]));
  const rows: BuilderCodesHistory['months'] = [];
  for (let start = `${read.firstDay.slice(0, 7)}-01`; start <= read.cursor; start = addDays(monthEnd(start.slice(0, 7)), 1)) {
    const month = start.slice(0, 7);
    const end = monthEnd(month);
    const from = read.firstDay > start ? read.firstDay : start;
    const to = end < read.cursor ? end : read.cursor;
    const days = daysBetween(from, to).length;
    const got = Math.min(days, daysRead.get(month) ?? 0);
    rows.push({ month, fees: got === 0 ? null : (fees.get(month) ?? 0), days, daysRead: got, whole: from === start && to === end && got === days });
  }
  return rows;
}

function historyData(read: BuilderOwnDays & { cursor: string; firstDay: string }, closedDay: string): BuilderCodesHistory {
  const wanted = addDays(read.cursor, -(BUILDER_CODES_HISTORY_DAYS - 1));
  const start = read.firstDay > wanted ? read.firstDay : wanted;
  const days = daysBetween(start, closedDay > read.cursor ? closedDay : read.cursor);
  const own = new Map(read.rows.map((row) => [row.day, row]));
  // The rule of the Trends page: a day whose total is far under those before it was not read whole, and is no day at all.
  const all = readDays(read.all, read.cursor);
  // A day no builder has a row for, or not read whole, was missed by the reading, whatever this builder's own row says. On
  // a day that was read, no file means no fill.
  const value = (day: string, of: (row: { fees: number; users: number }) => number): number | null => {
    if (!all.has(day)) return null;
    const row = own.get(day);
    return row ? of(row) : 0;
  };
  const fees = days.map((day) => value(day, (row) => row.fees));
  const users = days.map((day) => value(day, (row) => row.users));
  // The other two columns of the same rows: a day has them exactly when it has its fees.
  const beside = (column: 'newUsers' | 'volume') => days.map((day, index) => (fees[index] === null ? null : (own.get(day)?.[column] ?? 0)));
  const closed = days.filter((day) => day <= read.cursor).length;
  return {
    days,
    fees,
    users,
    newUsers: beside('newUsers'),
    volume: beside('volume'),
    months: monthRows(read),
    firstDay: read.firstDay,
    lastDay: read.cursor,
    daysRead: readOnly(fees).length,
    totalFees: readOnly(fees).reduce((sum, one) => sum + one, 0),
    recentDays: BUILDER_CODES_HISTORY_RECENT_DAYS,
    feesMedian: changeOver(fees.slice(0, closed)),
    usersMedian: changeOver(users.slice(0, closed)),
    allFeesMedian: changeOver(days.slice(0, closed).map((day) => all.get(day)?.fees ?? null)),
    best: bestDays(days, fees),
  };
}

export function historyBlock(read: BuilderOwnDays | null, closedDay: string, now: number): Block<BuilderCodesHistory> {
  if (!read) return unavailableBecause(HISTORY_NOT_READ);
  if (!read.tracked) return unavailableBecause(NOT_TRACKED);
  const { cursor, firstDay } = read;
  if (cursor === null || firstDay === null) return unavailableBecause(HISTORY_EMPTY);
  if (addDays(cursor, BUILDER_CODES_HISTORY_BEHIND_DAYS) < closedDay) return unavailableBecause(HISTORY_BEHIND);
  const status = ageStatus(read.readAt, now, BUILDER_CODES_TRENDS_STALE_AFTER_MS);
  return block([{ status, readAt: read.readAt, source: ['hyperliquid', 'liquidterminal'], reasons: status === 'stale' ? [HISTORY_STALE] : [] }], () => historyData({ ...read, cursor, firstDay }, closedDay));
}
