import { z } from 'zod';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import type { FundDayRow, FundDaySource } from '../../services/hype/hype.fund';
import { runBounded, type HourlyClient, type HourlyReader, type ReadLimits } from './bounded-read';

/* The statements of `hype_fund_day`. Days are `YYYY-MM-DD` and times epoch milliseconds on the way in and out. */

const detailSchema = z.object({
  hours: z.array(z.tuple([z.number(), z.number(), z.number()])).length(24),
  sizes: z.array(z.tuple([z.number(), z.number(), z.number()])),
  gaps: z.array(z.tuple([z.number(), z.number()])),
});
const rowSchema = z.object({
  day: z.string(),
  hype: z.number(),
  usd: z.number(),
  fills: z.number(),
  firstFillAt: z.number().nullable(),
  lastFillAt: z.number().nullable(),
  complete: z.boolean(),
  unverifiedFills: z.number(),
  unverifiedHype: z.number(),
  unverifiedUsd: z.number(),
  duplicates: z.number(),
  source: z.enum(['hyperliquid', 'hypedexer']),
  readAt: z.number(),
  credits: z.number(),
  detail: detailSchema.nullable(),
});

/** What the jobs need to know of a stored day. */
export interface StoredFundDay {
  day: string;
  complete: boolean;
  source: FundDaySource;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export class HypeFundDayRepository {
  constructor(
    private readonly writes: HourlyClient = prismaHistorical,
    private readonly reads: HourlyReader = prismaHistoricalPages
  ) {}

  /**
   * Writes a day. A day already stored whole is never touched; one stored in part is replaced, the credits it had cost
   * kept in the sum.
   *
   * @returns true when a row was written.
   */
  public async save(row: FundDayRow): Promise<boolean> {
    const written = await this.writes.$executeRaw`
      INSERT INTO hype_fund_day (day, hype, usd, fills, first_fill_at, last_fill_at, complete, unverified_fills, unverified_hype,
                                 unverified_usd, duplicates, source, read_at, credits, detail)
      VALUES (${row.day}::date, ${row.hype}::numeric, ${row.usd}::numeric, ${row.fills}, ${iso(row.firstFillAt)}::timestamptz,
              ${iso(row.lastFillAt)}::timestamptz, ${row.complete}, ${row.unverified.fills}, ${row.unverified.hype}::numeric,
              ${row.unverified.usd}::numeric, ${row.duplicates}, ${row.source}, ${iso(row.readAt)}::timestamptz, ${row.credits},
              ${JSON.stringify(row.detail)}::jsonb)
      ON CONFLICT (day) DO UPDATE SET
        hype = EXCLUDED.hype, usd = EXCLUDED.usd, fills = EXCLUDED.fills, first_fill_at = EXCLUDED.first_fill_at,
        last_fill_at = EXCLUDED.last_fill_at, complete = EXCLUDED.complete, unverified_fills = EXCLUDED.unverified_fills,
        unverified_hype = EXCLUDED.unverified_hype, unverified_usd = EXCLUDED.unverified_usd, duplicates = EXCLUDED.duplicates,
        source = EXCLUDED.source, read_at = EXCLUDED.read_at, credits = hype_fund_day.credits + EXCLUDED.credits, detail = EXCLUDED.detail
      WHERE NOT hype_fund_day.complete`;
    return written > 0;
  }

  /** Every stored day, oldest first; the detail (up to 50 KB a day) only from `detailFrom` on. */
  public async readDays(detailFrom: string, limits: ReadLimits = {}): Promise<FundDayRow[]> {
    const rows = await runBounded(
      this.reads,
      limits,
      (client) => client.$queryRaw`
        SELECT to_char(day, 'YYYY-MM-DD') AS day, hype::float8 AS hype, usd::float8 AS usd, fills,
               (extract(epoch FROM first_fill_at) * 1000)::float8 AS "firstFillAt", (extract(epoch FROM last_fill_at) * 1000)::float8 AS "lastFillAt",
               complete, unverified_fills AS "unverifiedFills", unverified_hype::float8 AS "unverifiedHype", unverified_usd::float8 AS "unverifiedUsd",
               duplicates, source, (extract(epoch FROM read_at) * 1000)::float8 AS "readAt", credits,
               CASE WHEN day >= ${detailFrom}::date THEN detail END AS detail
        FROM hype_fund_day
        ORDER BY day`
    );
    return z
      .array(rowSchema)
      .parse(rows)
      .map(({ unverifiedFills, unverifiedHype, unverifiedUsd, ...row }) => ({ ...row, unverified: { fills: unverifiedFills, hype: unverifiedHype, usd: unverifiedUsd } }));
  }

  public async storedDays(): Promise<StoredFundDay[]> {
    return this.writes.$queryRaw<StoredFundDay[]>`SELECT to_char(day, 'YYYY-MM-DD') AS day, complete, source FROM hype_fund_day ORDER BY day`;
  }

  /** Estimated credits the history fill has spent so far. */
  public async creditsSpent(): Promise<number> {
    const [row] = await this.writes.$queryRaw<{ spent: number }[]>`SELECT coalesce(sum(credits), 0)::int AS spent FROM hype_fund_day`;
    return row?.spent ?? 0;
  }
}
