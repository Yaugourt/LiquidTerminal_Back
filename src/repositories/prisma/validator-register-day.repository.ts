import { z } from 'zod';
import { validatorStatusSchema } from '../../contracts/validators/shared';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import type { RegisterDay } from '../../services/validators/validators.history';
import { runBounded, type HourlyClient, type HourlyReader, type ReadLimits } from './bounded-read';

/* The statements of `validator_register_day`. Days are `YYYY-MM-DD` and times epoch milliseconds on the way in and out. */

const daySchema = z.object({
  day: z.string(),
  readAt: z.number(),
  rows: z.array(z.object({ validator: z.string(), stake: z.number(), status: validatorStatusSchema, commission: z.number() })),
});

export class ValidatorRegisterDayRepository {
  constructor(
    private readonly writes: HourlyClient = prismaHistorical,
    private readonly reads: HourlyReader = prismaHistoricalPages
  ) {}

  /** Writes a day once, all its validators in one statement: the first reading stays. @returns true when it was written. */
  public async save({ day, readAt, rows }: RegisterDay): Promise<boolean> {
    if (rows.length === 0) return false;
    const written = await this.writes.$executeRaw`
      INSERT INTO validator_register_day (day, validator, stake_hype, status, commission, read_at)
      SELECT ${day}::date, r.validator, r.stake, r.status, r.commission, ${new Date(readAt).toISOString()}::timestamptz
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(validator text, stake numeric, status text, commission numeric)
      WHERE NOT EXISTS (SELECT 1 FROM validator_register_day WHERE day = ${day}::date)
      ON CONFLICT (day, validator) DO NOTHING`;
    return written > 0;
  }

  public async has(day: string): Promise<boolean> {
    const rows = await this.writes.$queryRaw<unknown[]>`SELECT 1 FROM validator_register_day WHERE day = ${day}::date LIMIT 1`;
    return rows.length > 0;
  }

  /** The stored days from `from` on, oldest first. */
  public async readDays(from: string, limits: ReadLimits = {}): Promise<RegisterDay[]> {
    const rows = await runBounded(
      this.reads,
      limits,
      (client) => client.$queryRaw`
        SELECT to_char(day, 'YYYY-MM-DD') AS day, (extract(epoch FROM min(read_at)) * 1000)::float8 AS "readAt",
               jsonb_agg(jsonb_build_object('validator', validator, 'stake', stake_hype, 'status', status, 'commission', commission) ORDER BY stake_hype DESC, validator) AS rows
        FROM validator_register_day
        WHERE day >= ${from}::date
        GROUP BY day
        ORDER BY day`
    );
    return z.array(daySchema).parse(rows);
  }
}
