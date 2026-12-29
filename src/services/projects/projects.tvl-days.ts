import { DAILY_RECORD_KEEP_DAYS } from '../../constants/daily-records';
import { ProjectTvlDayRepository, type TvlDay } from '../../repositories/prisma/project-tvl-day.repository';
import type { SeriesPoint } from '../../types/defillama-context.types';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { addDays, dayOf } from '../hype/hype.days';
import { projectsTvlDailyEnabled } from './projects.switches';

/**
 * The days of a history up to `to`, each by its first point: the rule of `seriesEnds`, on every day. What comes after `to` still
 * moves, and what is past the retention would only be deleted again. Pure.
 */
export function tvlDays(points: readonly SeriesPoint[] | null, to: string): TvlDay[] {
  const from = addDays(to, -DAILY_RECORD_KEEP_DAYS);
  const days = new Map<string, number>();
  for (const { t, v } of points ?? []) {
    const day = dayOf(t);
    if (day >= from && day <= to && !days.has(day) && Number.isFinite(v)) days.set(day, v);
  }
  return [...days].map(([day, tvlUsd]) => ({ day, tvlUsd }));
}

/** What the daily reading of the histories (`projects.moves.service.ts`) does with the points it does not need itself. */
export interface TvlDaysStore {
  keep: (slug: string, points: readonly SeriesPoint[] | null, to: string, readAt: number) => Promise<void>;
  /** Once a pass: the rows over 1,100 days old. */
  clean: (to: string) => Promise<void>;
}

const guarded = async (run: () => Promise<unknown>): Promise<void> => {
  if (!projectsTvlDailyEnabled()) return;
  try {
    await run();
  } catch (error) {
    logDeduplicator.warn('Projects TVL by day: not stored, the pass of the next day brings the whole history again', { error: error instanceof Error ? error.message : String(error) });
  }
};

/** Never throws: the reading goes on without the table. */
export function projectTvlDays(repository: Pick<ProjectTvlDayRepository, 'save' | 'deleteBefore'> = new ProjectTvlDayRepository()): TvlDaysStore {
  return {
    keep: (slug, points, to, readAt) => guarded(() => repository.save(slug, tvlDays(points, to), readAt)),
    clean: (to) => guarded(() => repository.deleteBefore(addDays(to, -DAILY_RECORD_KEEP_DAYS))),
  };
}
