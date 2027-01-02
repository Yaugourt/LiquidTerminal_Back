import { z } from 'zod';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import type { BackfillDay } from '../../services/validators/validators.backfill';
import type { StakeDay } from '../../services/validators/validators.history';
import { runBounded, type HourlyClient, type HourlyReader, type ReadLimits } from './bounded-read';

/*
 * The statements of `validator_stake_day`: the days written by hand from the provider's history. Days are `YYYY-MM-DD` and
 * times epoch milliseconds on the way in and out.
 */

const daySchema = z.object({ day: z.string(), readAt: z.number(), rows: z.array(z.object({ validator: z.string(), stake: z.number() })) });

export class ValidatorStakeDayRepository {
  constructor(
    private readonly writes: HourlyClient = prismaHistorical,
    private readonly reads: HourlyReader = prismaHistoricalPages
  ) {}

  /** Writes a day once, all its validators in one statement: what is there stays. @returns true when it was written. */
  public async save({ day, readAt, rows }: BackfillDay): Promise<boolean> {
    if (rows.length === 0) return false;
    const written = await this.writes.$executeRaw`
      INSERT INTO validator_stake_day (day, validator, stake_hype, predicted_apr, uptime, read_at)
      SELECT ${day}::date, r.validator, r.stake, r.apr, r.uptime, ${new Date(readAt).toISOString()}::timestamptz
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(validator text, stake numeric, apr numeric, uptime numeric)
      WHERE NOT EXISTS (SELECT 1 FROM validator_stake_day WHERE day = ${day}::date)
      ON CONFLICT (day, validator) DO NOTHING`;
    return written > 0;
  }

  /** The days that need no call: written by hand already, or read from the register on that day. */
  public async knownDays(from: string): Promise<string[]> {
    const rows = await this.writes.$queryRaw<{ day: string }[]>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day FROM validator_stake_day WHERE day >= ${from}::date
      UNION
      SELECT to_char(day, 'YYYY-MM-DD') FROM validator_register_day WHERE day >= ${from}::date
      ORDER BY 1`;
    return rows.map(({ day }) => day);
  }

  /** The stored days from `from` on, oldest first. The source gives no status and no commission: null, never a guess. */
  public async readDays(from: string, limits: ReadLimits = {}): Promise<StakeDay[]> {
    const rows = await runBounded(
      this.reads,
      limits,
      (client) => client.$queryRaw`
        SELECT to_char(day, 'YYYY-MM-DD') AS day, (extract(epoch FROM max(read_at)) * 1000)::float8 AS "readAt",
               jsonb_agg(jsonb_build_object('validator', validator, 'stake', stake_hype) ORDER BY stake_hype DESC, validator) AS rows
        FROM validator_stake_day
        WHERE day >= ${from}::date
        GROUP BY day
        ORDER BY day`
    );
    return z
      .array(daySchema)
      .parse(rows)
      .map((one) => ({ ...one, rows: one.rows.map((row) => ({ ...row, status: null, commission: null })) }));
  }
}
