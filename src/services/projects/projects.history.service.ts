import { hypeCopyKey } from '../../constants/hype';
import { PROJECTS_HISTORY_CACHE_KEY, PROJECTS_HISTORY_EMPTY_TTL_S, PROJECTS_HISTORY_TIMEOUT_MS, PROJECTS_HISTORY_TTL_S, PROJECTS_SERIES_CACHE_KEY } from '../../constants/projects';
import type { ProjectHistory } from '../../contracts/projects/history';
import { cacheService } from '../../core/cache.service';
import { redisService } from '../../core/redis.service';
import { ProjectTvlDayRepository } from '../../repositories/prisma/project-tvl-day.repository';
import type { CandlesCopy } from '../hype/hype.inputs';
import { historyCopy, hypeAt, projectHistoryData, weekDaysTo, type HistoryCopy, type HypeAt } from './projects.history';

/*
 * The reads behind the stored days of the linked projects: the table `project_tvl_day`, written once a day, and HYPE's daily
 * closes as the HYPE section already holds them in Redis. No upstream call: a visitor costs a Redis read, and the table is
 * read at most once an hour for the Overview and once an hour per series for a project page.
 */

/** HYPE at 00:00 UTC by day, from the closes the HYPE section holds; empty when it holds none. */
async function heldPrices(): Promise<HypeAt> {
  const raw = await redisService.get(hypeCopyKey('candles'));
  const copy = raw ? (JSON.parse(raw) as { readAt?: number; data?: CandlesCopy }) : null;
  return copy?.data && typeof copy.readAt === 'number' ? hypeAt(copy.data.hype, copy.readAt) : new Map();
}

/** The Overview's copy, or null while the table is empty. */
export async function loadHistory(): Promise<HistoryCopy | null> {
  return cacheService.getOrSet<HistoryCopy | null>(
    PROJECTS_HISTORY_CACHE_KEY,
    async () => {
      const read = await new ProjectTvlDayRepository().readSpans(weekDaysTo, { timeoutMs: PROJECTS_HISTORY_TIMEOUT_MS });
      return read ? historyCopy(read, await heldPrices().catch(() => new Map<string, number>()), Date.now()) : null;
    },
    (copy) => (copy && copy.hype.every((price) => price !== null) ? PROJECTS_HISTORY_TTL_S : PROJECTS_HISTORY_EMPTY_TTL_S)
  );
}

/** One project's line with the time it was read. */
export interface SeriesCopy {
  readAt: number;
  history: ProjectHistory | null;
}

/** `slug`: a series of the index, taken from our own catalogue, never from the address asked for. */
export async function loadSeries(slug: string): Promise<SeriesCopy> {
  return cacheService.getOrSet<SeriesCopy>(
    PROJECTS_SERIES_CACHE_KEY(slug),
    async () => {
      const days = await new ProjectTvlDayRepository().readDays(slug, { timeoutMs: PROJECTS_HISTORY_TIMEOUT_MS });
      const prices = await heldPrices().catch(() => new Map<string, number>());
      return { readAt: Date.now(), history: projectHistoryData(days, prices) };
    },
    (copy) => (copy.history?.inHype.some((value) => value !== null) ? PROJECTS_HISTORY_TTL_S : PROJECTS_HISTORY_EMPTY_TTL_S)
  );
}
