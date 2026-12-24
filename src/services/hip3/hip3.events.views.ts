import {
  HIP3_EVENTS_LOOK_KEY,
  HIP3_EVENTS_MARKET_DAYS,
  HIP3_EVENTS_SINCE_KEY,
  HIP3_EVENTS_VIEW_ACTIVE_S,
  HIP3_EVENTS_VIEW_KEY,
  HIP3_EVENTS_VIEW_ROWS,
  HIP3_EVENTS_VIEW_TIMEOUT_MS,
} from '../../constants/hip3.events';
import { hip3EventsViewSchema, type Hip3EventsView } from '../../contracts/hip3/events';
import { redisService } from '../../core/redis.service';
import { viewScheduler, type ViewDef } from '../../core/viewScheduler';
import { Hip3DexEventRepository } from '../../repositories/prisma/hip3-dex-event.repository';
import { logDeduplicator } from '../../utils/logDeduplicator';
import type { EventsCopy } from './hip3.events.view';

/** What the view leans on. Every one has a default; the tests give fakes. */
export interface Hip3EventsViewsDeps {
  repository: Pick<Hip3DexEventRepository, 'readRecent' | 'readLatestHalts'>;
  scheduler: Pick<typeof viewScheduler, 'peek' | 'refresh'>;
  /** The two moments the tracker keeps in Redis (when it began, when it last looked), as text; null when there is none or Redis cannot be read. */
  readMoments: () => Promise<{ since: string | null; look: string | null }>;
  now: () => number;
}

const defaultDeps = (): Hip3EventsViewsDeps => ({
  repository: new Hip3DexEventRepository(),
  scheduler: viewScheduler,
  readMoments: async () => ({ since: await redisService.get(HIP3_EVENTS_SINCE_KEY), look: await redisService.get(HIP3_EVENTS_LOOK_KEY) }),
  now: () => Date.now(),
});

const momentOf = (raw: string | null): number | null => {
  const ms = raw === null ? NaN : Number(raw);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
};

/**
 * The view of the journal (`hip3:events:v1`): the newest `HIP3_EVENTS_VIEW_ROWS` rows of the HIP-3 journal and of the
 * Perpetuals journal's HIP-3 markets, the latest halt or resume of each DEX, and when the tracker began and last
 * looked. Computed by the scheduler while someone watches it (every minute) and by the tracker right after it wrote,
 * never by a request; a request only reads the last value: `peek` marks the view as watched and never computes it nor
 * waits for it. One key, whatever a request names: the filters slice the rows in memory.
 */
export class Hip3EventsViews {
  private static instance: Hip3EventsViews;

  /** The last stored value that was checked against its shape, so that a copy is parsed once, not per request. */
  private parsed: { computedAt: string; view: Hip3EventsView | null } | null = null;

  constructor(private readonly deps: Hip3EventsViewsDeps = defaultDeps()) {}

  public static getInstance(): Hip3EventsViews {
    if (!Hip3EventsViews.instance) Hip3EventsViews.instance = new Hip3EventsViews();
    return Hip3EventsViews.instance;
  }

  /** The scheduler's view. Computed only while asked: no idle period. */
  public view(): ViewDef<Hip3EventsView> {
    return { key: HIP3_EVENTS_VIEW_KEY, cadence: { activeS: HIP3_EVENTS_VIEW_ACTIVE_S, idleS: 0 }, compute: () => this.compute() };
  }

  /** Reads the journal: two bounded row reads, one halt read, two moments from Redis. Throws when the database cannot be read, so the scheduler keeps its last value. */
  public async compute(): Promise<Hip3EventsView> {
    const limits = { timeoutMs: HIP3_EVENTS_VIEW_TIMEOUT_MS };
    const marketSince = this.deps.now() - HIP3_EVENTS_MARKET_DAYS * 86_400_000;
    const [rows, halts, moments] = await Promise.all([
      this.deps.repository.readRecent(HIP3_EVENTS_VIEW_ROWS, marketSince, limits),
      this.deps.repository.readLatestHalts(limits),
      this.deps.readMoments().catch(() => ({ since: null, look: null })),
    ]);
    return { rows, halts, since: momentOf(moments.since), lookedAt: momentOf(moments.look) };
  }

  /** Computes the view now and keeps it (the tracker calls it after a write). Throws when the journal cannot be read. */
  public async refresh(): Promise<void> {
    await this.deps.scheduler.refresh(this.view());
  }

  /**
   * The last value with the time it was computed, or null when there is none yet (the scheduler computes it within
   * seconds of this first look). A stored value that does not match its shape is no value.
   */
  public async peek(): Promise<EventsCopy | null> {
    const result = await this.deps.scheduler.peek(this.view());
    if (!result) return null;
    if (this.parsed?.computedAt !== result.computedAt) {
      const checked = hip3EventsViewSchema.safeParse(result.data);
      if (!checked.success) logDeduplicator.warn('HIP-3 events: a stored view does not match its shape, it is left out');
      this.parsed = { computedAt: result.computedAt, view: checked.success ? checked.data : null };
    }
    return this.parsed.view ? { view: this.parsed.view, computedAt: Date.parse(result.computedAt) } : null;
  }
}
