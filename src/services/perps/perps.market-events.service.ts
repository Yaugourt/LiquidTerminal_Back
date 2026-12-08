import { MARKET_EVENTS_LOCK, MARKET_EVENTS_LOCK_TTL_S, MARKET_EVENTS_SINCE_KEY, MARKET_EVENTS_STATE_KEY, MARKET_EVENTS_TICK_MS } from '../../constants/perps.market';
import { redisService } from '../../core/redis.service';
import { PerpMarketEventRepository } from '../../repositories/prisma/perp-market-event.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { snapshotUnfitReason } from './perps.history';
import { diffMarkets, seedState, trackerStateSchema, unchanged, type TrackerState } from './perps.market-events';
import { marketPageEnabled } from './perps.market.switches';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** Where the tracker keeps the last state of every market. Every one has the Redis implementation below; the tests give a fake. */
export interface MarketEventsStore {
  /** The stored state; null when there is none (a first run) or it is not what this version writes. Throws when Redis cannot be asked: that is not "no state". */
  readState(): Promise<TrackerState | null>;
  writeState(state: TrackerState): Promise<void>;
  /** Marks the moment the journal began. */
  writeSince(ms: number): Promise<void>;
}

/** The state in Redis, with no expiry (see `MARKET_EVENTS_STATE_KEY`). */
export class RedisMarketEventsStore implements MarketEventsStore {
  public async readState(): Promise<TrackerState | null> {
    // `get` answers null for a key that is not there and for a Redis that cannot be asked. Only the first is a first run.
    if (!redisService.isHealthy()) throw new Error('Redis is not available');
    const raw = await redisService.get(MARKET_EVENTS_STATE_KEY);
    if (raw === null) {
      if (!redisService.isHealthy()) throw new Error('Redis is not available');
      return null;
    }
    try {
      const parsed = trackerStateSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  public async writeState(state: TrackerState): Promise<void> {
    await redisService.set(MARKET_EVENTS_STATE_KEY, JSON.stringify(state));
  }

  public async writeSince(ms: number): Promise<void> {
    await redisService.set(MARKET_EVENTS_SINCE_KEY, String(ms));
  }
}

/** What the tracker leans on. Every one has a default; the tests give fakes. */
export interface MarketEventsDeps {
  snapshots: { get(): Promise<PerpsSnapshot | null> };
  store: MarketEventsStore;
  repository: Pick<PerpMarketEventRepository, 'insertEvents'>;
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  now: () => number;
}

const defaultDeps = (): MarketEventsDeps => ({
  snapshots: PerpsSnapshotService.getInstance(),
  store: new RedisMarketEventsStore(),
  repository: new PerpMarketEventRepository(),
  lock: withDistributedLock,
  now: Date.now,
});

/**
 * The events tracker (R-M2): compares each whole market snapshot with the last state it stored and writes what
 * changed to the journal (`perp_market_events`), for native and HIP-3 markets alike.
 *
 * - No upstream call: the snapshot is a copy in RAM or Redis. Every 15 s a look compares the snapshot with this
 *   process's memory of the stored state; when nothing differs the look ends there, with no lock, no Redis read and no
 *   query (the state changes a few times a day).
 * - A difference is worked out under a lock that one instance holds, from the state in Redis (another instance may
 *   have written it a moment ago), so a restart or a second instance writes nothing twice. The events are written
 *   before the state: a failed write leaves the state as it was and the next look sees the change again; a state write
 *   that fails after the events were written replays the same change in the same minute, which the table's unique key
 *   refuses.
 * - Only snapshots that are whole and `ok` are read: one that lacks a source would make every market of it look
 *   delisted.
 * - A first run (no stored state) stores the state and writes no event.
 */
export class MarketEventsTracker {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  /** The state this process last stored or read, to tell a quiet look from one that has work to do. */
  private memory: TrackerState | null = null;

  constructor(private readonly deps: MarketEventsDeps = defaultDeps()) {}

  public start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), MARKET_EVENTS_TICK_MS);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at the snapshot. Public for the tests; never throws, and never overlaps a look of this process. */
  public async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const snapshot = await this.deps.snapshots.get();
      if (snapshot === null || snapshotUnfitReason(snapshot) !== null) return;
      const rows = snapshot.perps.rows;
      if (this.memory && unchanged(this.memory, rows)) return;
      await this.deps.lock(MARKET_EVENTS_LOCK, MARKET_EVENTS_LOCK_TTL_S, () => this.pass(snapshot), { renew: false });
    } catch (error) {
      logDeduplicator.warn('Perps market events: a look failed, it is repeated', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.running = false;
    }
  }

  private async pass(snapshot: PerpsSnapshot): Promise<void> {
    const rows = snapshot.perps.rows;
    const now = this.deps.now();
    const stored = await this.deps.store.readState();
    if (stored === null) {
      const state = seedState(rows, now);
      await this.deps.store.writeState(state);
      await this.deps.store.writeSince(now);
      this.memory = state;
      logDeduplicator.info('Perps market events: the journal begins', { markets: Object.keys(state.markets).length });
      return;
    }
    const { events, state } = diffMarkets(stored, rows, now);
    if (events.length > 0) await this.deps.repository.insertEvents(events);
    if (JSON.stringify(state) !== JSON.stringify(stored)) await this.deps.store.writeState(state);
    this.memory = state;
    if (events.length > 0) {
      logDeduplicator.info('Perps market events: changes written', { events: events.length, kinds: [...new Set(events.map((event) => event.kind))] });
    }
  }
}

/**
 * The events tracker, registered with the client initializer (`startPolling` / `stopPolling`).
 * `PERPS_MARKET_PAGE_ENABLED=false` turns it off with the page: no look, no write.
 */
export class PerpsMarketEventsService {
  private static instance: PerpsMarketEventsService;

  private tracker: MarketEventsTracker | null = null;

  constructor(private readonly deps?: MarketEventsDeps) {}

  public static getInstance(): PerpsMarketEventsService {
    if (!PerpsMarketEventsService.instance) PerpsMarketEventsService.instance = new PerpsMarketEventsService();
    return PerpsMarketEventsService.instance;
  }

  public startPolling(): void {
    if (!marketPageEnabled()) {
      logDeduplicator.info('Perps market events disabled (PERPS_MARKET_PAGE_ENABLED=false)');
      return;
    }
    this.tracker ??= new MarketEventsTracker(this.deps);
    this.tracker.start();
    logDeduplicator.info('Perps market events started', { lookEveryS: MARKET_EVENTS_TICK_MS / 1000 });
  }

  public stopPolling(): void {
    this.tracker?.stop();
  }
}
