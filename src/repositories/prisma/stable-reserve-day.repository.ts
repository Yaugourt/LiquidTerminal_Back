import { z } from 'zod';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import type { ReserveDay } from '../../services/stable/stable.yield';
import { runBounded, type HourlyClient, type HourlyReader, type ReadLimits } from './bounded-read';

/* The statements of `stable_reserve_day`. Days are `YYYY-MM-DD` and times epoch milliseconds on the way in and out. */

const rowSchema = z.object({
  day: z.string(),
  treasury: z.number(),
  linkedContract: z.number(),
  usdcSupply: z.number(),
  blockNumber: z.number(),
  blockAt: z.number(),
  readAt: z.number(),
});
const iso = (ms: number): string => new Date(ms).toISOString();

export class StableReserveDayRepository {
  constructor(
    private readonly writes: HourlyClient = prismaHistorical,
    private readonly reads: HourlyReader = prismaHistoricalPages
  ) {}

  /** Writes a day once: the first reading after 00:00 UTC stays. @returns true when a row was written. */
  public async save(row: ReserveDay): Promise<boolean> {
    const written = await this.writes.$executeRaw`
      INSERT INTO stable_reserve_day (day, treasury_usdc, linked_contract_usdc, usdc_supply, block_number, block_at, read_at)
      VALUES (${row.day}::date, ${row.treasury}::numeric, ${row.linkedContract}::numeric, ${row.usdcSupply}::numeric,
              ${row.blockNumber}, ${iso(row.blockAt)}::timestamptz, ${iso(row.readAt)}::timestamptz)
      ON CONFLICT (day) DO NOTHING`;
    return written > 0;
  }

  public async has(day: string): Promise<boolean> {
    const rows = await this.writes.$queryRaw<unknown[]>`SELECT 1 FROM stable_reserve_day WHERE day = ${day}::date`;
    return rows.length > 0;
  }

  /** Every stored day, oldest first. */
  public async readDays(limits: ReadLimits = {}): Promise<ReserveDay[]> {
    const rows = await runBounded(
      this.reads,
      limits,
      (client) => client.$queryRaw`
        SELECT to_char(day, 'YYYY-MM-DD') AS day, treasury_usdc::float8 AS treasury, linked_contract_usdc::float8 AS "linkedContract",
               usdc_supply::float8 AS "usdcSupply", block_number::float8 AS "blockNumber",
               (extract(epoch FROM block_at) * 1000)::float8 AS "blockAt", (extract(epoch FROM read_at) * 1000)::float8 AS "readAt"
        FROM stable_reserve_day
        ORDER BY day`
    );
    return z.array(rowSchema).parse(rows);
  }
}
