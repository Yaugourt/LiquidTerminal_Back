import { prismaHistorical } from '../../core/prisma.historical.service';

/** The mid of an outcome's first side at one read, in the row of its hour. Times are epoch ms. */
export interface Hip4MidHour {
  outcomeId: number;
  hourMs: number;
  mid: number;
  sampledAt: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The statements of `hip4_mid_hourly`. */
export class Hip4MidHourlyRepository {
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
