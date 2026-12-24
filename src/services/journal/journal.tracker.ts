import type { z } from 'zod';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';

/*
 * What every events journal shares: the state it remembers between two looks (kept in Redis, with no expiry), and the
 * loop that compares a fresh reading with that state and writes what changed. The Perpetuals market journal
 * (`perps.market-events.service.ts`) and the HIP-3 DEX journal (`hip3.events.service.ts`) are two small classes on top of
 * it; each owns only what is its own: what it reads, what counts as a change, and the table it writes.
 */

/** Where a journal keeps the last state it saw. Every one has the Redis implementation below; the tests give a fake. */
export interface JournalStore<TState> {
  /** The stored state; null when there is none (a first run) or it is not what this version writes. Throws when Redis cannot be asked: that is not "no state". */
  readState(): Promise<TState | null>;
  writeState(state: TState): Promise<void>;
  /** Marks the moment the journal began. */
  writeSince(ms: number): Promise<void>;
}

/** The state in Redis, with no expiry: a state that silently expired after a quiet month would make the next reading a first run, and the changes in between would be lost. */
export class RedisJournalStore<TState> implements JournalStore<TState> {
  constructor(
    private readonly keys: { state: string; since: string },
    private readonly schema: z.ZodType<TState>
  ) {}

  public async readState(): Promise<TState | null> {
    // `get` answers null for a key that is not there and for a Redis that cannot be asked. Only the first is a first run.
    if (!redisService.isHealthy()) throw new Error('Redis is not available');
    const raw = await redisService.get(this.keys.state);
    if (raw === null) {
      if (!redisService.isHealthy()) throw new Error('Redis is not available');
      return null;
    }
    try {
      const parsed = this.schema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  public async writeState(state: TState): Promise<void> {
    await redisService.set(this.keys.state, JSON.stringify(state));
  }

  public async writeSince(ms: number): Promise<void> {
    await redisService.set(this.keys.since, String(ms));
  }
}

/** What a journal tracker leans on. Every one has a default in the class that extends the tracker; the tests give fakes. */
export interface JournalDeps<TState, TEvent> {
  store: JournalStore<TState>;
  repository: { insertEvents(events: readonly TEvent[]): Promise<number> };
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  now: () => number;
}

/** How a journal is named and paced. */
export interface JournalOptions {
  /** Prefix of its log lines (`Perps market events`). */
  label: string;
  lockKey: string;
  lockTtlS: number;
  /** A look at the source every this many milliseconds. */
  tickMs: number;
}

/**
 * The loop of an events journal. A look reads the source; when what it reads shows nothing the tracker's own memory of
 * the stored state does not already hold, the difference is worked out under a lock that one instance holds, from the
 * state in Redis (another instance may have written it a moment ago), so a restart or a second instance writes
 * nothing twice. The events are written before the state: a failed write leaves the state as it was and the next look
 * sees the change again; a state write that fails after the events were written replays the same change, which the
 * table's unique key refuses. A first run (no stored state) stores the state and writes no event.
 */
export abstract class JournalTracker<TInput, TState, TEvent extends { kind: string }> {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  /** The state this process last stored or read, to tell a quiet look from one that has work to do. */
  private memory: TState | null = null;

  protected constructor(
    protected readonly deps: JournalDeps<TState, TEvent>,
    private readonly options: JournalOptions
  ) {}

  /** What this look reads, or null when nothing of it is fit to be read (a copy missing, old or partial): then nothing is compared, so nothing can look gone. */
  protected abstract load(): Promise<TInput | null>;
  /** Whether the input shows nothing `memory` does not hold: a quiet look ends here, with no lock, no Redis read and no query. */
  protected abstract isQuiet(memory: TState, input: TInput): boolean;
  /** The state a first reading seeds. */
  protected abstract seed(input: TInput, now: number): TState;
  /** The changes between the stored state and the input, and the state after them. */
  protected abstract diff(before: TState, input: TInput, now: number): { events: TEvent[]; state: TState };
  /** Extra fields of the log line written when the journal begins. */
  protected seedFields(_state: TState): Record<string, unknown> {
    return {};
  }
  /** Called after events were written, for whatever depends on them (a view to refresh). A failure here never undoes the write. */
  protected async afterWrite(_events: readonly TEvent[]): Promise<void> {}

  public start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.tickMs);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at the source. Public for the tests; never throws, and never overlaps a look of this process. */
  public async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const input = await this.load();
      if (input === null) return;
      if (this.memory && this.isQuiet(this.memory, input)) return;
      await this.deps.lock(this.options.lockKey, this.options.lockTtlS, () => this.pass(input), { renew: false });
    } catch (error) {
      logDeduplicator.warn(`${this.options.label}: a look failed, it is repeated`, { error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.running = false;
    }
  }

  private async pass(input: TInput): Promise<void> {
    const now = this.deps.now();
    const stored = await this.deps.store.readState();
    if (stored === null) {
      const state = this.seed(input, now);
      await this.deps.store.writeState(state);
      await this.deps.store.writeSince(now);
      this.memory = state;
      logDeduplicator.info(`${this.options.label}: the journal begins`, this.seedFields(state));
      return;
    }
    const { events, state } = this.diff(stored, input, now);
    if (events.length > 0) await this.deps.repository.insertEvents(events);
    if (JSON.stringify(state) !== JSON.stringify(stored)) await this.deps.store.writeState(state);
    this.memory = state;
    if (events.length > 0) {
      logDeduplicator.info(`${this.options.label}: changes written`, { events: events.length, kinds: [...new Set(events.map((event) => event.kind))] });
      try {
        await this.afterWrite(events);
      } catch (error) {
        logDeduplicator.warn(`${this.options.label}: the events are written, what depends on them was not refreshed`, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
}
