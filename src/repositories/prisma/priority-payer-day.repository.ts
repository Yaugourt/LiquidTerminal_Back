import { z } from 'zod';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import type { StoredPayers } from '../../services/priorityFees/priorityFees.payers';
import { runBounded, type HourlyClient, type HourlyReader, type ReadLimits } from './bounded-read';

/* The statements of `priority_payer_day`. Days are `YYYY-MM-DD` and times epoch milliseconds on the way in and out. */

const daySchema = z.object({
  day: z.string(),
  readAt: z.number(),
  rows: z.array(z.object({ address: z.string(), hype: z.number(), fills: z.number() })),
});

export class PriorityPayerDayRepository {
  constructor(
    private readonly writes: HourlyClient = prismaHistorical,
    private readonly reads: HourlyReader = prismaHistoricalPages
  ) {}

  /** Writes a day once, all its payers in one statement: the first ranking stays. @returns true when it was written. */
  public async save({ day, readAt, rows }: StoredPayers): Promise<boolean> {
    if (rows.length === 0) return false;
    const written = await this.writes.$executeRaw`
      INSERT INTO priority_payer_day (day, address, hype, fills, read_at)
      SELECT ${day}::date, r.address, r.hype, r.fills, ${new Date(readAt).toISOString()}::timestamptz
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(address text, hype numeric, fills int)
      WHERE NOT EXISTS (SELECT 1 FROM priority_payer_day WHERE day = ${day}::date)
      ON CONFLICT (day, address) DO NOTHING`;
    return written > 0;
  }

  public async has(day: string): Promise<boolean> {
    const rows = await this.writes.$queryRaw<unknown[]>`SELECT 1 FROM priority_payer_day WHERE day = ${day}::date LIMIT 1`;
    return rows.length > 0;
  }

  /** The stored days from `from` on, oldest first, each with its largest payer first. */
  public async readDays(from: string, limits: ReadLimits = {}): Promise<StoredPayers[]> {
    const rows = await runBounded(
      this.reads,
      limits,
      (client) => client.$queryRaw`
        SELECT to_char(day, 'YYYY-MM-DD') AS day, (extract(epoch FROM min(read_at)) * 1000)::float8 AS "readAt",
               jsonb_agg(jsonb_build_object('address', address, 'hype', hype, 'fills', fills) ORDER BY hype DESC, address) AS rows
        FROM priority_payer_day
        WHERE day >= ${from}::date
        GROUP BY day
        ORDER BY day`
    );
    return z.array(daySchema).parse(rows);
  }
}
