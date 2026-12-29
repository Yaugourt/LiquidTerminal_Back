import { PAYERS_COMPARED_DAYS, PAYERS_COMPARED_MIN, PAYERS_DAY_FREE_FIRST_MS, PAYERS_DAY_UNTIL_MS, PAYERS_DAYS_SHOWN, PAYERS_STALE_MS, PAYERS_TOP } from '../../constants/priorityFees.payers';
import { PRIORITY_FEES_PAYERS_LIMIT } from '../../constants/priorityFees';
import type { PfPayer } from '../../contracts/priorityFees/overview';
import { PAYERS_REASON, type PayersDay, type PriorityFeesPayers } from '../../contracts/priorityFees/payers';
import { DAY_MS } from '../perps/perps.history';
import { blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import type { DailyRow } from './priorityFees.inputs';
import type { Copy } from './priorityFees.overview';

/* Who paid the priority fees of each day, pure: when a ranking is the one of a closed day, and the figures of the stored days. */

/** The largest payers of a closed UTC day (`YYYY-MM-DD`), the largest first. */
export interface StoredPayers {
  day: string;
  readAt: number;
  rows: PfPayer[];
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const startOf = (day: string): number => Date.parse(`${day}T00:00:00Z`);

/** The closed day a ranking of the last 24 hours read at `at` stands for: null past the first hour of a day. */
export const closedDayAt = (at: number): string | null => (at % DAY_MS < PAYERS_DAY_UNTIL_MS ? dayOf(at - DAY_MS) : null);
/** The copy of the Overview has had its time: the paid read may be made. */
export const mayPayAt = (at: number): boolean => at % DAY_MS >= PAYERS_DAY_FREE_FIRST_MS;

/** A ranking as it is stored, addresses in lower case; null when it is not the one of the closed day asked. */
export function storedFrom(copy: Copy<PfPayer[]> | null, day: string): StoredPayers | null {
  if (!copy || copy.data.length === 0 || closedDayAt(copy.readAt) !== day) return null;
  return { day, readAt: copy.readAt, rows: copy.data.slice(0, PRIORITY_FEES_PAYERS_LIMIT).map((row) => ({ ...row, address: row.address.toLowerCase() })) };
}

const round = (value: number): number => Math.round(value * 1e6) / 1e6;
/** Null without a total, or when the ranking holds more than the day (its 24 hours end a little after it). */
const shareOf = (part: number, whole: number | null): number | null => (whole !== null && whole > 0 && part <= whole ? round(part / whole) : null);
function median(values: readonly (number | null)[]): number | null {
  const sorted = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = sorted.length >> 1;
  return round(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

/** One entry a UTC day from the first stored one to the last, the last 90. A day that was not kept has no figure. */
export function payersDays(stored: readonly StoredPayers[], totals: readonly DailyRow[]): PayersDay[] {
  if (stored.length === 0) return [];
  const byDay = new Map(stored.map((one) => [one.day, one]));
  const totalOf = new Map(totals.map((row) => [row.day, row]));
  const sets = new Map(stored.map((one) => [one.day, new Set(one.rows.map((row) => row.address))]));
  const last = startOf(stored[stored.length - 1].day);
  const first = Math.max(startOf(stored[0].day), last - (PAYERS_DAYS_SHOWN - 1) * DAY_MS);
  const days: PayersDay[] = [];
  for (let at = first; at <= last; at += DAY_MS) {
    const day = dayOf(at);
    const one = byDay.get(day);
    const before = Array.from({ length: PAYERS_COMPARED_DAYS }, (_, i) => sets.get(dayOf(at - (i + 1) * DAY_MS))).filter((set) => set !== undefined);
    const total = totalOf.get(day);
    const hype = total?.hype ?? null;
    if (!one) {
      days.push({ day, readAt: null, hype: null, payers: null, ranked: null, first: null, topTen: null, fresh: null, comparedDays: before.length });
      continue;
    }
    const paid = (count: number) => one.rows.slice(0, count).reduce((sum, row) => sum + row.hype, 0);
    days.push({
      day,
      readAt: one.readAt,
      hype,
      payers: total?.payers ?? null,
      ranked: one.rows.length,
      first: shareOf(paid(1), hype),
      topTen: shareOf(paid(PAYERS_TOP), hype),
      fresh: before.length >= PAYERS_COMPARED_MIN ? one.rows.filter((row) => !before.some((set) => set.has(row.address))).length : null,
      comparedDays: before.length,
    });
  }
  return days;
}

export interface PayersInput {
  /** Null: the database could not be read. Oldest first. */
  stored: StoredPayers[] | null;
  /** The HYPE and the payers of each day, the Overview's own copy. */
  totals: Copy<DailyRow[]> | null;
  collecting: boolean;
  now: number;
}

function storedPart({ stored, collecting, now }: PayersInput): Part {
  if (!stored) return missingPart(PAYERS_REASON.NO_DATA);
  if (stored.length === 0) return missingPart(collecting ? PAYERS_REASON.WAITING : PAYERS_REASON.OFF);
  const { readAt } = stored[stored.length - 1];
  const status = ageStatus(readAt, now, PAYERS_STALE_MS);
  return { status, readAt, source: ['hypedexer', 'liquidterminal'], reasons: [...(status === 'stale' ? [PAYERS_REASON.STALE] : []), ...(collecting ? [] : [PAYERS_REASON.OFF])] };
}
/** The totals of the days that were over when they were read: the row of the day in progress holds a part of it only. */
const closedTotals = ({ totals }: PayersInput): DailyRow[] => (totals ? totals.data.filter((row) => startOf(row.day) + DAY_MS <= totals.readAt) : []);
/** The totals of closed days do not move: their age is not the one of the figures. */
const totalsPart = ({ totals }: PayersInput): Part =>
  totals ? { status: 'ok', readAt: totals.readAt, source: ['hypedexer'], reasons: [], undated: true } : missingPart(PAYERS_REASON.TOTALS_NO_DATA);

export function buildPriorityFeesPayers(input: PayersInput): PriorityFeesPayers {
  return {
    collecting: input.collecting,
    block: blockNeedingAll(
      [storedPart(input)],
      () => {
        const days = payersDays(required(input.stored), closedTotals(input));
        const pick = (key: 'first' | 'topTen' | 'fresh') => median(days.map((one) => one[key]));
        return {
          limit: PRIORITY_FEES_PAYERS_LIMIT,
          days,
          summary: { days: days.filter((one) => one.topTen !== null).length, first: pick('first'), topTen: pick('topTen'), fresh: pick('fresh'), freshDays: days.filter((one) => one.fresh !== null).length },
          daysMissing: days.filter((one) => one.readAt === null).length,
        };
      },
      [totalsPart(input)]
    ),
  };
}
