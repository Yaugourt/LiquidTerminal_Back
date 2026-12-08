import {
  HIP3_EVENTS_LOCK,
  HIP3_EVENTS_LOCK_TTL_S,
  HIP3_EVENTS_LOOK_KEY,
  HIP3_EVENTS_LOOK_TTL_S,
  HIP3_EVENTS_SINCE_KEY,
  HIP3_EVENTS_STATE_KEY,
  HIP3_EVENTS_TICK_MS,
} from '../../constants/hip3.events';
import type { Hip3Reference } from '../../contracts/hip3/registry';
import { redisService } from '../../core/redis.service';
import { Hip3DexEventRepository } from '../../repositories/prisma/hip3-dex-event.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { JournalTracker, RedisJournalStore, type JournalDeps } from '../journal/journal.tracker';
import { readingsOf } from './hip3.events.copies';
import { diffEvents, hip3EventsStateSchema, isQuiet, seedState, type Hip3EventsInput, type Hip3EventsState, type NewHip3DexEvent } from './hip3.events';
import { Hip3DigestService, type Hip3DigestRead } from './hip3.digest.service';
import { Hip3EventsViews } from './hip3.events.views';
import { Hip3ReferenceReader } from './hip3.reference.reader';
import { hip3Enabled, hip3EventsEnabled } from './hip3.switches';

/** The state in Redis, with no expiry (see `HIP3_EVENTS_STATE_KEY`). */
export class RedisHip3EventsStore extends RedisJournalStore<Hip3EventsState> {
  constructor() {
    super({ state: HIP3_EVENTS_STATE_KEY, since: HIP3_EVENTS_SINCE_KEY }, hip3EventsStateSchema);
  }
}

/** What the tracker leans on. Every one has a default; the tests give fakes. Every copy is read from RAM or Redis: none calls an upstream. */
export interface Hip3EventsDeps extends JournalDeps<Hip3EventsState, NewHip3DexEvent> {
  /** The digest of the market snapshot with the metas copy of this process; null when there is none. */
  digest: () => Promise<Hip3DigestRead | null>;
  /** The registry, caps and limits copies as blocks. */
  reference: () => Promise<Hip3Reference>;
  repository: Pick<Hip3DexEventRepository, 'insertEvents'>;
  /** Records the moment of a look that read at least one copy it could trust. */
  heartbeat: (ms: number) => Promise<void>;
  /** Refreshes the view of the journal after a write. */
  refreshView: () => Promise<void>;
}

const defaultDeps = (): Hip3EventsDeps => ({
  digest: () => Hip3DigestService.getInstance().get(),
  reference: () => Hip3ReferenceReader.getInstance().get(),
  store: new RedisHip3EventsStore(),
  repository: new Hip3DexEventRepository(),
  lock: withDistributedLock,
  now: Date.now,
  heartbeat: (ms) => redisService.set(HIP3_EVENTS_LOOK_KEY, String(ms), HIP3_EVENTS_LOOK_TTL_S),
  refreshView: () => Hip3EventsViews.getInstance().refresh(),
});

/**
 * The HIP-3 events tracker (H-R9): once a minute it compares what the copies of the section say of each DEX with what it
 * saw last and writes to `hip3_dex_event` every change that held for ten minutes. The loop (lock, stored state, events
 * before state, first run seeds) is the shared `JournalTracker`; the rules of what is a change are `hip3.events.ts`, and
 * which copy may be read is `hip3.events.copies.ts`.
 *
 * - No upstream call: the digest, the caps, limits and registry copies are in RAM or Redis. A quiet minute compares
 *   the readings with this process's memory and ends there: no lock, no Redis read, no query.
 * - A copy that is missing, stale or partial gives no reading, so it can never look like something that disappeared;
 *   a look with no reading at all (every copy unfit) does nothing and records nothing.
 * - One writer at a time (the lock); a second instance reads the state the first wrote and finds nothing to write, and
 *   what it would write twice is refused by the table's unique key.
 */
export class Hip3EventsTracker extends JournalTracker<Hip3EventsInput, Hip3EventsState, NewHip3DexEvent> {
  constructor(protected readonly deps: Hip3EventsDeps = defaultDeps()) {
    super(deps, { label: 'HIP-3 events', lockKey: HIP3_EVENTS_LOCK, lockTtlS: HIP3_EVENTS_LOCK_TTL_S, tickMs: HIP3_EVENTS_TICK_MS });
  }

  protected async load(): Promise<Hip3EventsInput | null> {
    const at = this.deps.now();
    const [read, reference] = await Promise.all([this.deps.digest().catch(() => null), this.deps.reference()]);
    const readings = readingsOf(read, reference, at);
    if (readings.length === 0) return null;
    await this.deps.heartbeat(at).catch((error: unknown) => logDeduplicator.warn('HIP-3 events: the moment of the look could not be kept', { error: error instanceof Error ? error.message : String(error) }));
    return { at, readings };
  }

  protected isQuiet(memory: Hip3EventsState, input: Hip3EventsInput): boolean {
    return isQuiet(memory, input);
  }

  protected seed(input: Hip3EventsInput): Hip3EventsState {
    return seedState(input);
  }

  protected diff(before: Hip3EventsState, input: Hip3EventsInput, now: number): { events: NewHip3DexEvent[]; state: Hip3EventsState } {
    return diffEvents(before, input.readings, now);
  }

  protected seedFields(state: Hip3EventsState): Record<string, unknown> {
    return { facts: Object.keys(state.subjects).length };
  }

  protected async afterWrite(): Promise<void> {
    await this.deps.refreshView();
  }
}

/**
 * The events tracker, registered with the client initializer (`startPolling` / `stopPolling`).
 * `HIP3_ENABLED=false` or `HIP3_EVENTS_ENABLED=false` turns it off: no look, no write.
 */
export class Hip3EventsService {
  private static instance: Hip3EventsService;

  private tracker: Hip3EventsTracker | null = null;

  constructor(private readonly deps?: Hip3EventsDeps) {}

  public static getInstance(): Hip3EventsService {
    if (!Hip3EventsService.instance) Hip3EventsService.instance = new Hip3EventsService();
    return Hip3EventsService.instance;
  }

  public startPolling(): void {
    if (!hip3Enabled() || !hip3EventsEnabled()) {
      logDeduplicator.info('HIP-3 events disabled (HIP3_ENABLED or HIP3_EVENTS_ENABLED is false)');
      return;
    }
    this.tracker ??= new Hip3EventsTracker(this.deps);
    this.tracker.start();
    logDeduplicator.info('HIP-3 events started', { lookEveryS: HIP3_EVENTS_TICK_MS / 1000 });
  }

  public stopPolling(): void {
    this.tracker?.stop();
  }
}
