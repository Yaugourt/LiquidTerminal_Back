import { prismaHistorical } from '../../core/prisma.historical.service';

/** The TVL of a project at 00:00 UTC of a day (`YYYY-MM-DD`). */
export interface TvlDay {
  day: string;
  tvlUsd: number;
}

/** The statements of `project_tvl_day`. */
export class ProjectTvlDayRepository {
  /** All the days of a project in one statement (a day at most once in it). Only a new day, or one the index has corrected, is written. */
  public async save(slug: string, days: TvlDay[], readAt: number): Promise<number> {
    if (days.length === 0) return 0;
    return prismaHistorical.$executeRaw`
      INSERT INTO project_tvl_day (slug, day, tvl_usd, read_at)
      SELECT ${slug}, t.day::date, t.tvl_usd::float8, ${new Date(readAt).toISOString()}::timestamptz
      FROM unnest(${days.map(({ day }) => day)}::text[], ${days.map(({ tvlUsd }) => String(tvlUsd))}::text[]) AS t(day, tvl_usd)
      ON CONFLICT (slug, day) DO UPDATE SET tvl_usd = EXCLUDED.tvl_usd, read_at = EXCLUDED.read_at
      WHERE project_tvl_day.tvl_usd <> EXCLUDED.tvl_usd`;
  }

  public async deleteBefore(day: string): Promise<number> {
    return (await prismaHistorical.projectTvlDay.deleteMany({ where: { day: { lt: new Date(`${day}T00:00:00Z`) } } })).count;
  }
}
