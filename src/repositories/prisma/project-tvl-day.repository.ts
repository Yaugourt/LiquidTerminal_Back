import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import { runBounded, type HourlyReader, type ReadLimits } from './bounded-read';

/** The TVL of a project at 00:00 UTC of a day (`YYYY-MM-DD`). */
export interface TvlDay {
  day: string;
  tvlUsd: number;
}

/** One project over every stored day: where it starts and ends, and its best day (the latest one on a tie). */
export interface TvlSpan {
  slug: string;
  firstDay: string;
  lastDay: string;
  peakDay: string;
  peakUsd: number;
}

/** The statements of `project_tvl_day`. */
export class ProjectTvlDayRepository {
  constructor(private readonly reads: HourlyReader = prismaHistoricalPages) {}

  /** Every project's span, and its value on each of the days `daysOf` asks for once the last stored day is known. One snapshot. */
  public async readSpans(daysOf: (last: string) => string[], limits: ReadLimits = {}): Promise<{ spans: TvlSpan[]; points: Array<TvlDay & { slug: string }>; last: string } | null> {
    return runBounded(this.reads, limits, async (client) => {
      const spans = await client.$queryRaw<TvlSpan[]>`
        SELECT slug, min(day)::text AS "firstDay", max(day)::text AS "lastDay", max(tvl_usd)::float8 AS "peakUsd",
               (array_agg(day::text ORDER BY tvl_usd DESC, day DESC))[1] AS "peakDay"
          FROM project_tvl_day GROUP BY slug ORDER BY slug`;
      if (spans.length === 0) return null;
      const last = spans.reduce((newest, row) => (row.lastDay > newest ? row.lastDay : newest), spans[0].lastDay);
      const points = await client.$queryRaw<Array<TvlDay & { slug: string }>>`
        SELECT slug, day::text AS day, tvl_usd::float8 AS "tvlUsd" FROM project_tvl_day WHERE day = ANY(${daysOf(last)}::text[]::date[]) ORDER BY slug, day`;
      return { spans, points, last };
    });
  }

  /** The days of one project, oldest first. */
  public async readDays(slug: string, limits: ReadLimits = {}): Promise<TvlDay[]> {
    return runBounded(this.reads, limits, (client) => client.$queryRaw<TvlDay[]>`
      SELECT day::text AS day, tvl_usd::float8 AS "tvlUsd" FROM project_tvl_day WHERE slug = ${slug} ORDER BY day`);
  }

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
