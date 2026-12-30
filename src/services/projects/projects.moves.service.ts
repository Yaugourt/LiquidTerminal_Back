import { HyperliquidHypeClient } from '../../clients/hyperliquid/hype/hype.client';
import { HYPE_SPOT_COIN, hypeCopyKey } from '../../constants/hype';
import {
  PROJECTS_MOVES_CACHE_KEY,
  PROJECTS_MOVES_COPY_TTL_S,
  PROJECTS_MOVES_FROM_HOUR_MS,
  PROJECTS_MOVES_LOCK,
  PROJECTS_MOVES_LOCK_TTL_S,
  PROJECTS_MOVES_SPACING_MS,
  PROJECTS_MOVES_TICK_MS,
} from '../../constants/projects';
import { redisService } from '../../core/redis.service';
import type { HlSnapshotEntry, SeriesPoint } from '../../types/defillama-context.types';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { DefiLlamaContextService } from '../defillama/defillama-context.service';
import { readCloses, type CandlesCopy } from '../hype/hype.inputs';
import { hypeEnds, movesWindow, seriesEnds, type MovesCopy } from './projects.moves';
import { entryOf, type DirectoryRow } from './projects.overview';
import { loadMoves, readDirectory } from './projects.overview.service';
import { projectsMovesEnabled } from './projects.switches';
import { projectTvlDays, type TvlDaysStore } from './projects.tvl-days';

const DAY_MS = 86_400_000;

export interface HeldCloses {
  readAt: number;
  closes: [string, number][];
}

export interface ProjectsMovesDeps {
  load: () => Promise<MovesCopy | null>;
  save: (copy: MovesCopy) => Promise<void>;
  /** The series to read, each with the row it is drawn under. */
  projects: () => Promise<MovesCopy['projects']>;
  /** The TVL on Hyperliquid of one series, through the existing proxy. */
  history: (slug: string) => Promise<SeriesPoint[] | null>;
  /** Where the daily points of those series are kept (`project_tvl_day`). */
  days: TvlDaysStore;
  /** HYPE's daily closes as the HYPE section holds them, `[UTC day, close]`, and when they were read; null without a copy. */
  heldCloses: () => Promise<HeldCloses | null>;
  /** The same closes from Hyperliquid, for the days of the window only. */
  readCloses: (from: number, to: number) => Promise<[string, number][]>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  wait: (ms: number) => Promise<void>;
  now: () => number;
}

/**
 * The series of the linked rows that have value on Hyperliquid in the index. Several rows may point to one series: it is
 * drawn once, under the row that names the series itself, else the oldest row.
 */
export function movesProjects(directory: readonly DirectoryRow[], snapshot: readonly HlSnapshotEntry[]): MovesCopy['projects'] {
  const projects: MovesCopy['projects'] = {};
  const own = new Set<string>();
  for (const row of [...directory].sort((a, b) => a.id - b.id)) {
    const entry = row.defillamaSlug ? entryOf(snapshot, row.defillamaSlug) : null;
    if (!entry || !(entry.hlTvl > 0)) continue;
    const names = row.defillamaSlug === entry.slug;
    if (projects[entry.slug] === undefined || (names && !own.has(entry.slug))) projects[entry.slug] = row.id;
    if (names) own.add(entry.slug);
  }
  return projects;
}

const defaultDeps = (): ProjectsMovesDeps => ({
  load: loadMoves,
  save: (copy) => redisService.set(PROJECTS_MOVES_CACHE_KEY, JSON.stringify(copy), PROJECTS_MOVES_COPY_TTL_S),
  projects: async () => {
    const [directory, snapshot] = await Promise.all([readDirectory(), DefiLlamaContextService.getInstance().getHlSnapshot()]);
    return movesProjects(directory.rows, snapshot);
  },
  history: async (slug) => (await DefiLlamaContextService.getInstance().getTvlHistory(slug)).hl,
  days: projectTvlDays(),
  heldCloses: async () => {
    const raw = await redisService.get(hypeCopyKey('candles'));
    const copy = raw ? (JSON.parse(raw) as { readAt?: number; data?: CandlesCopy }) : null;
    return copy?.data && typeof copy.readAt === 'number' ? { readAt: copy.readAt, closes: copy.data.hype } : null;
  },
  readCloses: async (from, to) => readCloses(await HyperliquidHypeClient.getInstance().dailyCandles(HYPE_SPOT_COIN, from, to)),
  lock: withDistributedLock,
  enabled: projectsMovesEnabled,
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
});

/**
 * The daily reading of the TVL histories (about 28 free reads a day, one every two seconds), kept as one copy in Redis. A look
 * every hour: it reads the series the day's window does not have yet, so a series that failed is asked again and one that
 * answered is not. Visitors read the copy and never cause a read. The daily points of each history are kept too, in
 * `project_tvl_day`. Never throws.
 */
export class ProjectsMovesService {
  private static instance: ProjectsMovesService;

  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: ProjectsMovesDeps = defaultDeps()) {}

  public static getInstance(): ProjectsMovesService {
    if (!ProjectsMovesService.instance) ProjectsMovesService.instance = new ProjectsMovesService();
    return ProjectsMovesService.instance;
  }

  public startPolling(): void {
    if (this.timer) return;
    if (!this.deps.enabled()) {
      logDeduplicator.info('Projects moves: the daily reading is switched off');
      return;
    }
    this.timer = startGuardedInterval('Projects moves', () => this.step(), PROJECTS_MOVES_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look. @returns the copy it wrote, or null when there was nothing to do or nothing could be read. */
  public async step(): Promise<MovesCopy | null> {
    // The first hour of a day is left to the index to write its point.
    if (!this.deps.enabled() || this.deps.now() % DAY_MS < PROJECTS_MOVES_FROM_HOUR_MS) return null;
    let written: MovesCopy | null = null;
    try {
      await this.deps.lock(PROJECTS_MOVES_LOCK, PROJECTS_MOVES_LOCK_TTL_S, async () => {
        written = await this.read();
      }, { renew: true });
    } catch (error) {
      logDeduplicator.warn('Projects moves: nothing was read, the next look tries again', { error: error instanceof Error ? error.message : String(error) });
    }
    return written;
  }

  private async read(): Promise<MovesCopy | null> {
    const window = movesWindow(this.deps.now());
    const last = await this.deps.load();
    const held = last?.to === window.to ? last : null;
    if (held && held.failed.length === 0) return null;
    const projects = held?.projects ?? (await this.deps.projects());
    const slugs = held ? held.failed : Object.keys(projects).sort();
    if (slugs.length === 0) return null;
    const hype = held?.hype ?? (await this.hype(window));
    const read: MovesCopy['read'] = { ...held?.read };
    const failed: string[] = [];
    let answered = 0;
    for (const [i, slug] of slugs.entries()) {
      if (i > 0) await this.deps.wait(PROJECTS_MOVES_SPACING_MS);
      try {
        const points = await this.deps.history(slug);
        read[slug] = seriesEnds(points, window);
        answered += 1;
        await this.deps.days.keep(slug, points, window.to, this.deps.now());
      } catch {
        failed.push(slug);
      }
    }
    // Nothing answered: the copy of the day before stays, dated by its own window.
    if (answered === 0) throw new Error('No series could be read');
    const copy: MovesCopy = { readAt: this.deps.now(), ...window, hype, projects, read, failed };
    await this.deps.save(copy);
    await this.deps.days.clean(window.to);
    logDeduplicator.info('Projects moves: a window was read', { to: window.to, read: answered, failed: failed.length });
    return copy;
  }

  /**
   * HYPE at both ends: from the closes already held, else one small read of the days needed. Visits to the HYPE section
   * renew the held ones: read before the window ended, their last close is only the price of that moment.
   */
  private async hype(window: { from: string; to: string }): Promise<MovesCopy['hype']> {
    const copy = await this.deps.heldCloses().catch(() => null);
    const held = copy && copy.readAt >= Date.parse(window.to) ? hypeEnds(copy.closes, window) : null;
    if (held) return held;
    const read = hypeEnds(await this.deps.readCloses(Date.parse(window.from) - DAY_MS, Date.parse(window.to) - 1), window);
    if (!read) throw new Error('HYPE has no close at both ends of the window');
    return read;
  }
}
