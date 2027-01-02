import { MARKET_EVENTS_LOCK, MARKET_EVENTS_LOCK_TTL_S, MARKET_EVENTS_SINCE_KEY, MARKET_EVENTS_STATE_KEY, MARKET_EVENTS_TICK_MS } from '../../constants/perps.market';
import type { MarketRow } from '../../contracts/perps/market-rows';
import { PerpMarketEventRepository } from '../../repositories/prisma/perp-market-event.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { JournalTracker, RedisJournalStore, type JournalDeps, type JournalStore } from '../journal/journal.tracker';
import { snapshotUnfitReason } from './perps.history';
import { diffMarkets, seedState, trackerStateSchema, unchanged, type NewMarketEvent, type TrackerState } from './perps.market-events';
import { marketPageEnabled } from './perps.market.switches';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** Where the tracker keeps the last state of every market. Every one has the Redis implementation below; the tests give a fake. */
export type MarketEventsStore = JournalStore<TrackerState>;

/** The state in Redis, with no expiry (see `MARKET_EVENTS_STATE_KEY`). */
export class RedisMarketEventsStore extends RedisJournalStore<TrackerState> {
  constructor() {
    super({ state: MARKET_EVENTS_STATE_KEY, since: MARKET_EVENTS_SINCE_KEY }, trackerStateSchema);
  }
}

/** What the tracker leans on. Every one has a default; the tests give fakes. */
export interface MarketEventsDeps extends JournalDeps<TrackerState, NewMarketEvent> {
  snapshots: { get(): Promise<PerpsSnapshot | null> };
  repository: Pick<PerpMarketEventRepository, 'insertEvents'>;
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
 * changed to the journal (`perp_market_events`), for native and HIP-3 markets alike. The loop (lock, stored state,
 * events before state, first run) is the shared `JournalTracker`; what is this journal's own is below.
 *
 * - No upstream call: the snapshot is a copy in RAM or Redis. Every 15 s a look compares the snapshot with this
 *   process's memory of the stored state; when nothing differs the look ends there, with no lock, no Redis read and no
 *   query (the state changes a few times a day).
 * - Only snapshots that are whole and `ok` are read: one that lacks a source would make every market of it look
 *   delisted.
 */
export class MarketEventsTracker extends JournalTracker<readonly MarketRow[], TrackerState, NewMarketEvent> {
  constructor(protected readonly deps: MarketEventsDeps = defaultDeps()) {
    super(deps, { label: 'Perps market events', lockKey: MARKET_EVENTS_LOCK, lockTtlS: MARKET_EVENTS_LOCK_TTL_S, tickMs: MARKET_EVENTS_TICK_MS });
  }

  protected async load(): Promise<readonly MarketRow[] | null> {
    const snapshot = await this.deps.snapshots.get();
    return snapshot === null || snapshotUnfitReason(snapshot) !== null ? null : snapshot.perps.rows;
  }

  protected isQuiet(memory: TrackerState, rows: readonly MarketRow[]): boolean {
    return unchanged(memory, rows);
  }

  protected seed(rows: readonly MarketRow[], now: number): TrackerState {
    return seedState(rows, now);
  }

  protected diff(before: TrackerState, rows: readonly MarketRow[], now: number): { events: NewMarketEvent[]; state: TrackerState } {
    return diffMarkets(before, rows, now);
  }

  protected seedFields(state: TrackerState): Record<string, unknown> {
    return { markets: Object.keys(state.markets).length };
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
