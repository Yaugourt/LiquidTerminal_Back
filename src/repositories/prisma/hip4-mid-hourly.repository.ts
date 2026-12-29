import { z } from 'zod';
import { HOURLY_READ_TIMEOUT_MS } from '../../constants/hourly-records';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import { runBounded, type HourlyReader } from './bounded-read';

/** The mid of an outcome's first side at one read, in the row of its hour. Times are epoch ms. */
export interface Hip4MidHour {
  outcomeId: number;
  hourMs: number;
  mid: number;
  sampledAt: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

const moverSchema = z.object({ outcomeId: z.number(), first: z.number(), last: z.number(), compared: z.number(), points: z.array(z.tuple([z.number(), z.number()])) });
const spanSchema = z.object({ sinceMs: z.number().nullable(), lastAt: z.number().nullable() });

export interface Hip4MoversQuery {
  outcomeIds: readonly number[];
  /** The window, hour labels, both ends counted. */
  fromMs: number;
  toMs: number;
  /** An outcome is compared when it has a reading at or before `startByMs` and one at or after `seenSinceMs`. */
  startByMs: number;
  seenSinceMs: number;
  limit: number;
}

export interface Hip4Movers {
  compared: number;
  movers: Array<{ outcomeId: number; first: number; last: number; points: Array<[number, number]> }>;
}

/** The statements of `hip4_mid_hourly`. */
export class Hip4MidHourlyRepository {
  /** @param reads where the history reads go: the pages pool, a visitor waits on it. */
  constructor(private readonly reads: HourlyReader = prismaHistoricalPages) {}

  /**
   * The outcomes of `outcomeIds` whose mid differs the most between their first and last reading of the window, with
   * their readings. A mid of exactly 0.5 is an empty book and is left out. At most `limit` outcomes.
   */
  public async readMovers({ outcomeIds, fromMs, toMs, startByMs, seenSinceMs, limit }: Hip4MoversQuery): Promise<Hip4Movers> {
    if (outcomeIds.length === 0) return { compared: 0, movers: [] };
    const rows = await runBounded(this.reads, { timeoutMs: HOURLY_READ_TIMEOUT_MS }, (client) => client.$queryRaw`
      WITH read AS (
        SELECT outcome_id, hour_start, mid
        FROM hip4_mid_hourly
        WHERE hour_start >= ${iso(fromMs)}::timestamptz AND hour_start <= ${iso(toMs)}::timestamptz
          AND outcome_id = ANY(${[...outcomeIds]}::int[]) AND mid <> 0.5
      ), ends AS (
        SELECT outcome_id, (array_agg(mid ORDER BY hour_start))[1] AS first, (array_agg(mid ORDER BY hour_start DESC))[1] AS last
        FROM read
        GROUP BY outcome_id
        HAVING min(hour_start) <= ${iso(startByMs)}::timestamptz AND max(hour_start) >= ${iso(seenSinceMs)}::timestamptz
      ), top AS (
        SELECT outcome_id, first, last, (count(*) OVER ())::int AS compared
        FROM ends
        ORDER BY abs(last - first) DESC, outcome_id
        LIMIT ${limit}
      )
      SELECT top.outcome_id AS "outcomeId", top.first, top.last, top.compared,
             json_agg(json_build_array((extract(epoch FROM read.hour_start) * 1000)::float8, read.mid) ORDER BY read.hour_start) AS points
      FROM top JOIN read USING (outcome_id)
      GROUP BY top.outcome_id, top.first, top.last, top.compared
      ORDER BY abs(top.last - top.first) DESC, top.outcome_id`);
    const read = z.array(moverSchema).parse(rows);
    return { compared: read[0]?.compared ?? 0, movers: read.map(({ outcomeId, first, last, points }) => ({ outcomeId, first, last, points })) };
  }

  /** The first hour of the record and the last read behind its newest hour; both null when the table is empty. */
  public async readSpan(): Promise<{ sinceMs: number | null; lastAt: number | null }> {
    const rows = await runBounded(this.reads, { timeoutMs: HOURLY_READ_TIMEOUT_MS }, (client) => client.$queryRaw`
      SELECT (extract(epoch FROM (SELECT min(hour_start) FROM hip4_mid_hourly)) * 1000)::float8 AS "sinceMs",
             (extract(epoch FROM (SELECT max(sampled_at) FROM hip4_mid_hourly WHERE hour_start = (SELECT max(hour_start) FROM hip4_mid_hourly))) * 1000)::float8 AS "lastAt"`);
    return z.array(spanSchema).parse(rows)[0] ?? { sinceMs: null, lastAt: null };
  }

  /** One statement for the whole batch (an outcome at most once in it). A stored read that is newer stays. */
  public async save(rows: Hip4MidHour[]): Promise<number> {
    return prismaHistorical.$executeRaw`
      INSERT INTO hip4_mid_hourly (outcome_id, hour_start, mid, sampled_at)
      SELECT t.outcome_id::integer, t.hour_start::timestamptz, t.mid::float8, t.sampled_at::timestamptz
      FROM unnest(
        ${rows.map((row) => String(row.outcomeId))}::text[],
        ${rows.map((row) => iso(row.hourMs))}::text[],
        ${rows.map((row) => String(row.mid))}::text[],
        ${rows.map((row) => iso(row.sampledAt))}::text[]
      ) AS t(outcome_id, hour_start, mid, sampled_at)
      ON CONFLICT (outcome_id, hour_start) DO UPDATE SET mid = EXCLUDED.mid, sampled_at = EXCLUDED.sampled_at
      WHERE hip4_mid_hourly.sampled_at < EXCLUDED.sampled_at`;
  }

  public async deleteBefore(hourMs: number): Promise<number> {
    return (await prismaHistorical.hip4MidHourly.deleteMany({ where: { hourStart: { lt: new Date(hourMs) } } })).count;
  }
}
