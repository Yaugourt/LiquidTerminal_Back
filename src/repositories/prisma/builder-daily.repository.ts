import { prismaHistoricalPages } from '../../core/prisma.historical.service';
import { runBounded, type HourlyReader } from './bounded-read';
import { BUILDER_CODES_TRENDS_PUBLISH_LAG_DAYS } from '../../constants/builder-codes';
import { addDays } from '../../services/builders/builder-growth.util';

/*
 * The statements of `builder_daily` that the Builder codes Trends page reads: one grouped statement per block, run in one
 * transaction (one snapshot, one time limit). Days are `YYYY-MM-DD` strings on the way in and out (cast to `date` in the
 * statement, so the session's time zone never moves a day). Read only: nothing here writes.
 */

/** Everything the table says about one day with at least one row, summed over builders. */
export interface DayTotals {
  day: string;
  /** Builder fees, dollars. */
  fees: number;
  /** Builder-user pairs: the sum over builders of their unique users of the day. */
  pairs: number;
  /** The pairs of the day seen for the first time: a user's first day through that builder. Part of `pairs`. */
  newPairs: number;
  /** Builders with at least one fill. */
  active: number;
  rows: number;
  /** The fees of the day's largest 1, 5 and 10 builders (over every tracked builder). */
  top1: number;
  top5: number;
  top10: number;
}

export interface BuilderTotal {
  id: number;
  address: string;
  name: string | null;
  total: number;
  /** The last day whose file was read for it, whether it had a fill or not. Given for the largest builders of the range. */
  readTo?: string | null;
}

/** One cell of the daily fees: a builder (`-1`: every builder outside the largest) on one day. */
export interface FeeCell {
  bid: number;
  day: string;
  fees: number;
}

/** One stored row of a builder: its builder fees and the volume of the same fills (price times size, each user's side). */
export interface RateCell {
  bid: number;
  day: string;
  fees: number;
  volume: number;
}

export interface BuilderHistoryRead {
  readAt: number;
  /** Rows of the table of tracked builders. */
  tracked: number;
  /** The tracked builders whose files were not read up to the last stored day shown, and the earliest day one of them was read to (null: never); null when none is behind. */
  behind: { builders: number; readTo: string | null } | null;
  /** First day of the daily table; null when it holds nothing. */
  firstDay: string | null;
  /** First day of the range shown (never before `firstDay`). */
  start: string | null;
  /** Last day of the range shown: see `lastDayShown`. */
  end: string;
  /** The days of the table from before the range (for the 60 day median) to `end`. */
  days: DayTotals[];
  /** Builders with fees in the range, largest first: the largest few with their names, and how many there are in all. */
  largest: BuilderTotal[];
  buildersInRange: number;
  /** Fees of every builder outside `largest`, summed, over the range. */
  othersTotal: number;
  cells: FeeCell[];
  /** The last `rateDays` days to `end`, whatever the range: the largest builders of those days, and their rows. */
  rates: { start: string; largest: BuilderTotal[]; cells: RateCell[] };
}

export interface BuilderHistoryQuery {
  /** Days of the range (`null`: from the first stored day). */
  rangeDays: number | null;
  /** The last whole UTC day (yesterday). */
  closedDay: string;
  /** First day the weekly table needs. */
  weeksFrom: string;
  /** Days read before the first one shown. */
  lookbackDays: number;
  /** Builders given their own series. */
  largest: number;
  /** Days of the fee rates, ending with the range. */
  rateDays: number;
  timeoutMs: number;
}

/** What the tables say of one builder over a few weeks. */
export interface BuilderOwnDays {
  readAt: number;
  /** False: the address is not in the table of tracked builders, and the rest is empty. */
  tracked: boolean;
  /** Last day whose file was read for this builder; null before the first. */
  cursor: string | null;
  /** Its first stored day, whatever the days asked for. */
  firstDay: string | null;
  /** Its stored days: one without a file has no row. `newUsers`: the users of the day whose first day it was. */
  rows: Array<{ day: string; fees: number; users: number; newUsers: number; volume: number }>;
  /** Fees of every tracked builder, a row a day that has at least one. */
  all: Array<{ day: string; fees: number }>;
  /** Its fees by month (`YYYY-MM`), over every stored day; a month without a fill has no row. */
  months: Array<{ month: string; fees: number }>;
  /** Days with at least one row of any builder, by month, from its first day to its cursor. */
  monthDays: Array<{ month: string; days: number }>;
}

export interface BuilderOwnDaysQuery {
  /** Lower case. */
  address: string;
  from: string;
  to: string;
  timeoutMs: number;
}

/**
 * The last day of the range. The files of a day come one to three days after it closes, so while the table is no later
 * than that, the range ends on its last day: the days still to come are not holes. A table further behind than that is
 * late, and the range runs to yesterday so the days it lacks are shown as not read.
 */
export function lastDayShown(lastStored: string | null, closedDay: string): string {
  if (lastStored === null || lastStored > closedDay) return closedDay;
  return addDays(lastStored, BUILDER_CODES_TRENDS_PUBLISH_LAG_DAYS) >= closedDay ? lastStored : closedDay;
}

const toNumber = (value: unknown): number => Number(value);

export class BuilderDailyRepository {
  constructor(private readonly reads: HourlyReader = prismaHistoricalPages) {}

  public async readHistory(query: BuilderHistoryQuery, now: number = Date.now()): Promise<BuilderHistoryRead> {
    return runBounded(this.reads, { timeoutMs: query.timeoutMs }, async (client) => {
      const [{ tracked }] = await client.$queryRaw<Array<{ tracked: number }>>`SELECT count(*)::int AS tracked FROM builder_tracked`;
      const [{ first, last }] = await client.$queryRaw<Array<{ first: string | null; last: string | null }>>`SELECT min(day)::text AS first, max(day)::text AS last FROM builder_daily`;
      const end = lastDayShown(last, query.closedDay);
      const ratesFrom = addDays(end, -(query.rateDays - 1));
      const rateStart = first !== null && ratesFrom < first ? first : ratesFrom;
      if (first === null) return { readAt: now, tracked: toNumber(tracked), behind: null, firstDay: null, start: null, end, days: [], largest: [], buildersInRange: 0, othersTotal: 0, cells: [], rates: { start: rateStart, largest: [], cells: [] } };

      const newest = last !== null && last < end ? last : end;
      const [late] = await client.$queryRaw<Array<{ builders: number; never: boolean | null; oldest: string | null }>>`
        SELECT count(*)::int AS builders, bool_or(cursor IS NULL) AS never, min(cursor)::text AS oldest FROM builder_tracked
         WHERE cursor IS NULL OR cursor < ${newest}::date`;

      const wanted = query.rangeDays === null ? first : addDays(end, -(query.rangeDays - 1));
      const start = wanted < first ? first : wanted;
      const from = addDays(start < query.weeksFrom ? start : query.weeksFrom, -query.lookbackDays);

      const days = await client.$queryRaw<Array<Record<keyof DayTotals, unknown>>>`
        SELECT day::text AS day, sum(fees)::float8 AS fees, sum(users)::float8 AS pairs, sum(new_users)::float8 AS "newPairs",
               (count(*) FILTER (WHERE fills > 0))::int AS active, count(*)::int AS rows,
               coalesce(sum(fees) FILTER (WHERE rn <= 1), 0)::float8 AS top1,
               coalesce(sum(fees) FILTER (WHERE rn <= 5), 0)::float8 AS top5,
               coalesce(sum(fees) FILTER (WHERE rn <= 10), 0)::float8 AS top10
          FROM (SELECT day, fees, users, new_users, fills, row_number() OVER (PARTITION BY day ORDER BY fees DESC) AS rn
                  FROM builder_daily WHERE day BETWEEN ${from}::date AND ${end}::date) ranked
         GROUP BY day ORDER BY day`;

      const totals = await client.$queryRaw<Array<{ builder_id: number; total: number }>>`
        SELECT builder_id, sum(fees)::float8 AS total FROM builder_daily
         WHERE day BETWEEN ${start}::date AND ${end}::date GROUP BY builder_id HAVING sum(fees) > 0 ORDER BY total DESC`;
      const topIds = totals.slice(0, query.largest).map((row) => row.builder_id);
      const othersTotal = totals.slice(query.largest).reduce((sum, row) => sum + toNumber(row.total), 0);
      const meta = topIds.length === 0 ? [] : await client.$queryRaw<Array<{ id: number; address: string; name: string | null; cursor: string | null }>>`SELECT id, address, name, cursor::text AS cursor FROM builder_tracked WHERE id = ANY(${topIds}::int[])`;
      const metaById = new Map(meta.map((row) => [row.id, row]));
      const cells = await client.$queryRaw<Array<{ bid: number; day: string; fees: number }>>`
        SELECT CASE WHEN builder_id = ANY(${topIds}::int[]) THEN builder_id ELSE -1 END AS bid, day::text AS day, sum(fees)::float8 AS fees
          FROM builder_daily WHERE day BETWEEN ${start}::date AND ${end}::date GROUP BY 1, 2`;

      const rateRows = await client.$queryRaw<Array<{ bid: number; address: string; name: string | null; total: number; day: string; fees: number; volume: number }>>`
        WITH largest AS (
          SELECT builder_id, sum(fees) AS total FROM builder_daily WHERE day BETWEEN ${rateStart}::date AND ${end}::date
           GROUP BY builder_id HAVING sum(fees) > 0 ORDER BY total DESC LIMIT ${query.largest}::int)
        SELECT d.builder_id AS bid, t.address, t.name, largest.total::float8 AS total, d.day::text AS day, d.fees::float8 AS fees, d.volume::float8 AS volume
          FROM builder_daily d JOIN largest USING (builder_id) JOIN builder_tracked t ON t.id = d.builder_id
         WHERE d.day BETWEEN ${rateStart}::date AND ${end}::date ORDER BY largest.total DESC, d.builder_id, d.day`;

      return {
        readAt: now,
        tracked: toNumber(tracked),
        behind: late && toNumber(late.builders) > 0 ? { builders: toNumber(late.builders), readTo: late.never ? null : late.oldest } : null,
        firstDay: first,
        start,
        end,
        days: days.map((row) => ({
          day: String(row.day),
          fees: toNumber(row.fees),
          pairs: toNumber(row.pairs),
          newPairs: toNumber(row.newPairs),
          active: toNumber(row.active),
          rows: toNumber(row.rows),
          top1: toNumber(row.top1),
          top5: toNumber(row.top5),
          top10: toNumber(row.top10),
        })),
        largest: topIds.map((id, index) => ({ id, address: String(metaById.get(id)?.address ?? '').toLowerCase(), name: metaById.get(id)?.name ?? null, total: toNumber(totals[index].total), readTo: metaById.get(id)?.cursor ?? null })),
        buildersInRange: totals.length,
        othersTotal,
        cells: cells.map((row) => ({ bid: toNumber(row.bid), day: String(row.day), fees: toNumber(row.fees) })),
        rates: {
          start: rateStart,
          largest: [...new Map(rateRows.map((row) => [toNumber(row.bid), { id: toNumber(row.bid), address: String(row.address).toLowerCase(), name: row.name ?? null, total: toNumber(row.total) }])).values()],
          cells: rateRows.map((row) => ({ bid: toNumber(row.bid), day: String(row.day), fees: toNumber(row.fees), volume: toNumber(row.volume) })),
        },
      };
    });
  }

  /** One builder between two days, with the total of the day over every builder beside it. An address not tracked costs one lookup. */
  public async readBuilderDays(query: BuilderOwnDaysQuery, now: number = Date.now()): Promise<BuilderOwnDays> {
    return runBounded(this.reads, { timeoutMs: query.timeoutMs }, async (client) => {
      const [builder] = await client.$queryRaw<Array<{ id: number; cursor: string | null; first: string | null }>>`
        SELECT id, cursor::text AS cursor, (SELECT min(day)::text FROM builder_daily WHERE builder_id = t.id) AS first
          FROM builder_tracked t WHERE address = ${query.address}`;
      if (!builder) return { readAt: now, tracked: false, cursor: null, firstDay: null, rows: [], all: [], months: [], monthDays: [] };
      const rows = await client.$queryRaw<Array<{ day: string; fees: number; users: number; newUsers: number; volume: number }>>`
        SELECT day::text AS day, fees::float8 AS fees, users, new_users AS "newUsers", volume::float8 AS volume FROM builder_daily
         WHERE builder_id = ${builder.id}::int AND day BETWEEN ${query.from}::date AND ${query.to}::date ORDER BY day`;
      const all = await client.$queryRaw<Array<{ day: string; fees: number }>>`
        SELECT day::text AS day, sum(fees)::float8 AS fees FROM builder_daily
         WHERE day BETWEEN ${query.from}::date AND ${query.to}::date GROUP BY day ORDER BY day`;
      const months = await client.$queryRaw<Array<{ month: string; fees: number }>>`
        SELECT to_char(day, 'YYYY-MM') AS month, sum(fees)::float8 AS fees FROM builder_daily
         WHERE builder_id = ${builder.id}::int AND day <= ${query.to}::date GROUP BY 1 ORDER BY 1`;
      // One index probe a day, not a scan of every builder's rows.
      const monthDays = builder.first === null || builder.cursor === null ? [] : await client.$queryRaw<Array<{ month: string; days: number }>>`
        SELECT to_char(d, 'YYYY-MM') AS month, count(*)::int AS days
          FROM generate_series(${builder.first}::date, LEAST(${builder.cursor}::date, ${query.to}::date), interval '1 day') AS d
         WHERE EXISTS (SELECT 1 FROM builder_daily b WHERE b.day = d::date) GROUP BY 1 ORDER BY 1`;
      return {
        readAt: now,
        tracked: true,
        cursor: builder.cursor,
        firstDay: builder.first,
        rows: rows.map((row) => ({ day: String(row.day), fees: toNumber(row.fees), users: toNumber(row.users), newUsers: toNumber(row.newUsers), volume: toNumber(row.volume) })),
        all: all.map((row) => ({ day: String(row.day), fees: toNumber(row.fees) })),
        months: months.map((row) => ({ month: String(row.month), fees: toNumber(row.fees) })),
        monthDays: monthDays.map((row) => ({ month: String(row.month), days: toNumber(row.days) })),
      };
    });
  }
}
