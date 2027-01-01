/**
 * The daily history the Trends tests run on. `trends-daily-2026-12-19.json` is real: the `builder_daily` rows of 15 of the
 * largest builders over the 35 days 2026-11-15 to 2026-12-19, aggregated from Hyperliquid's public daily files with the
 * repo's own `aggregateCsv`, read on 2026-12-21 (every file of those days existed). `historyOf` recounts, in plain loops
 * written here, what the statements of `BuilderDailyRepository` return for those rows, so the pure blocks are
 * checked against a count that does not come from the code under test, and the real SQL against the same count.
 *
 * `syntheticRows` makes longer series for the ranges the real file is too short for: the numbers are generated and the
 * tests that use them say so.
 */
import type { BuilderHistoryRead, BuilderOwnDays, DayTotals } from '../../../src/repositories/prisma/builder-daily.repository';
import fixture from './trends-daily-2026-12-19.json';

export interface DailyRow {
  builderId: number;
  day: string;
  fees: number;
  volume: number;
  fills: number;
  users: number;
  newUsers: number;
}
export interface TrackedBuilder {
  id: number;
  address: string;
  name: string | null;
}

export const REAL_BUILDERS: TrackedBuilder[] = fixture.builders;
/**
 * The recording does not hold the first days of the users, so the new users of a row are SYNTHETIC: a third of its users,
 * rounded down. They test the sums, not a figure.
 */
export const newUsersOf = (users: number): number => Math.floor(users / 3);
export const REAL_ROWS: DailyRow[] = fixture.rows.map((row) => ({ ...row, newUsers: newUsersOf(row.users) }));
/** The clock of the recorded history: the morning of 2026-12-21, read the files up to the 19th. */
export const HISTORY_AT = Date.UTC(2026, 11, 21, 12, 0, 0);
export const HISTORY_END = '2026-12-19';

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** What the statements return for `rows`: the range of `rangeDays` days ending at `end` (all the table when null). */
export function historyOf(rows: readonly DailyRow[], builders: readonly TrackedBuilder[], query: { rangeDays: number | null; end: string; largest?: number; rateDays?: number }, readAt = HISTORY_AT): BuilderHistoryRead {
  const largestCount = query.largest ?? 12;
  const ratesFrom = addDays(query.end, -((query.rateDays ?? 30) - 1));
  const inWindow = rows.filter((row) => row.day <= query.end);
  if (inWindow.length === 0) return { readAt, tracked: builders.length, behind: null, firstDay: null, start: null, end: query.end, days: [], largest: [], buildersInRange: 0, othersTotal: 0, cells: [], rates: { start: ratesFrom, largest: [], cells: [] } };
  const firstDay = inWindow.map((row) => row.day).sort()[0];
  const wanted = query.rangeDays === null ? firstDay : addDays(query.end, -(query.rangeDays - 1));
  const start = wanted < firstDay ? firstDay : wanted;

  const days = [...new Set(inWindow.map((row) => row.day))].sort().map((day): DayTotals => {
    const list = inWindow.filter((row) => row.day === day).sort((a, b) => b.fees - a.fees);
    const top = (k: number) => list.slice(0, k).reduce((sum, row) => sum + row.fees, 0);
    return {
      day,
      fees: list.reduce((sum, row) => sum + row.fees, 0),
      pairs: list.reduce((sum, row) => sum + row.users, 0),
      newPairs: list.reduce((sum, row) => sum + row.newUsers, 0),
      active: list.filter((row) => row.fills > 0).length,
      rows: list.length,
      top1: top(1),
      top5: top(5),
      top10: top(10),
    };
  });

  const range = inWindow.filter((row) => row.day >= start);
  const totals = new Map<number, number>();
  for (const row of range) totals.set(row.builderId, (totals.get(row.builderId) ?? 0) + row.fees);
  const ranked = [...totals.entries()].filter(([, total]) => total > 0).sort((a, b) => b[1] - a[1]);
  const top = ranked.slice(0, largestCount);
  const topIds = new Set(top.map(([id]) => id));
  const cells = new Map<string, number>();
  for (const row of range) {
    const bid = topIds.has(row.builderId) ? row.builderId : -1;
    cells.set(`${bid}|${row.day}`, (cells.get(`${bid}|${row.day}`) ?? 0) + row.fees);
  }
  const rateStart = ratesFrom < firstDay ? firstDay : ratesFrom;
  const recent = inWindow.filter((row) => row.day >= rateStart);
  const recentTotal = (id: number) => recent.filter((row) => row.builderId === id).reduce((sum, row) => sum + row.fees, 0);
  const leaders = builders.map((builder) => ({ ...builder, total: recentTotal(builder.id) })).filter(({ total }) => total > 0).sort((a, b) => b.total - a.total).slice(0, largestCount);

  return {
    readAt,
    tracked: builders.length,
    behind: null,
    firstDay,
    end: query.end,
    start,
    days,
    largest: top.map(([id, total]) => {
      const builder = builders.find((entry) => entry.id === id) as TrackedBuilder;
      return { id, address: builder.address, name: builder.name, total };
    }),
    buildersInRange: ranked.length,
    othersTotal: ranked.slice(largestCount).reduce((sum, [, total]) => sum + total, 0),
    cells: [...cells.entries()].map(([key, fees]) => {
      const [bid, day] = key.split('|');
      return { bid: Number(bid), day, fees };
    }),
    rates: {
      start: rateStart,
      largest: leaders,
      cells: leaders.flatMap(({ id }) => recent.filter((row) => row.builderId === id).map(({ day, fees, volume }) => ({ bid: id, day, fees, volume }))),
    },
  };
}

/** What `readBuilderDays` returns for one builder of `rows` whose files were read up to `cursor`. */
export function ownDaysOf(rows: readonly DailyRow[], builderId: number, query: { from: string; to: string; cursor?: string | null }, readAt = HISTORY_AT): BuilderOwnDays {
  const own = rows.filter((row) => row.builderId === builderId);
  const inside = (row: DailyRow) => row.day >= query.from && row.day <= query.to;
  const all = new Map<string, number>();
  for (const row of rows.filter(inside)) all.set(row.day, (all.get(row.day) ?? 0) + row.fees);
  const cursor = query.cursor === undefined ? HISTORY_END : query.cursor;
  const firstDay = own.map((row) => row.day).sort()[0] ?? null;
  const months = new Map<string, number>();
  for (const row of own.filter((entry) => entry.day <= query.to)) months.set(row.day.slice(0, 7), (months.get(row.day.slice(0, 7)) ?? 0) + row.fees);
  const monthDays = new Map<string, number>();
  if (firstDay !== null && cursor !== null) for (const day of new Set(rows.map((row) => row.day))) if (day >= firstDay && day <= cursor && day <= query.to) monthDays.set(day.slice(0, 7), (monthDays.get(day.slice(0, 7)) ?? 0) + 1);
  return {
    readAt,
    tracked: true,
    cursor,
    firstDay,
    rows: own.filter(inside).map(({ day, fees, users, newUsers, volume }) => ({ day, fees, users, newUsers, volume })).sort((a, b) => a.day.localeCompare(b.day)),
    all: [...all.entries()].map(([day, fees]) => ({ day, fees })).sort((a, b) => a.day.localeCompare(b.day)),
    months: [...months.entries()].map(([month, fees]) => ({ month, fees })).sort((a, b) => a.month.localeCompare(b.month)),
    monthDays: [...monthDays.entries()].map(([month, count]) => ({ month, days: count })).sort((a, b) => a.month.localeCompare(b.month)),
  };
}

/** Synthetic (generated, not real): `builders` builders over `days` days ending at `end`, a slow weekly wave and a steady decline of the smaller ones. */
export function syntheticRows(end: string, days: number, builders = 20): DailyRow[] {
  const rows: DailyRow[] = [];
  for (let i = 0; i < days; i++) {
    const day = addDays(end, -(days - 1 - i));
    for (let b = 1; b <= builders; b++) {
      const fees = Math.round((100_000 / b ** 1.3) * (1 + 0.3 * Math.sin((i + b) / 3)) * 100) / 100;
      const users = 20 + ((i * b) % 7);
      rows.push({ builderId: b, day, fees, volume: fees * 400, fills: 50 + b, users, newUsers: newUsersOf(users) });
    }
  }
  return rows;
}
export const syntheticBuilders = (count = 20): TrackedBuilder[] => Array.from({ length: count }, (_, i) => ({ id: i + 1, address: `0x${(i + 1).toString(16).padStart(40, '0')}`, name: null }));
