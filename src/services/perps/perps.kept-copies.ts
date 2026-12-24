import { redisService } from '../../core/redis.service';
import { FairGate } from '../../utils/fairGate';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { SingleFlight } from '../../utils/singleFlight';

/** What `KeptCopies` leans on. Every one has a default in the services that use it; the tests give fakes. */
export interface KeptCopiesDeps {
  cache: Pick<typeof redisService, 'get' | 'set'>;
  now: () => number;
}

/** How a family of copies is kept: how many reads at once, how long a copy lives in Redis, and what a log line calls it. */
export interface KeptCopiesOptions<Copy> {
  /** Reads at once in this process; a read that finds no free slot is refused, never queued (the pool is shared with other pages). */
  concurrency: number;
  /** Seconds a copy stays in Redis, so a busy moment or a failed read can still serve the last one. */
  keepS: number;
  /** Checks a copy read from Redis: null when it does not have the expected shape (it is then read again). */
  parse: (raw: unknown) => Copy | null;
  /** The words of a warning when a read fails, for example `Perps funding: a history could not be read`. */
  failure: string;
}

/**
 * The shared copies of the hourly histories (Open interest, Funding): a series is served from Redis while it is
 * younger than its TTL and read again after, by one read at a time per flight key, at most `concurrency` at once
 * in this process. When no slot is free or the read fails, the last copy is served (the caller's builder says how
 * old it is from `computedAt`); with none, the caller refuses the request rather than queues it.
 */
export class KeptCopies<Copy extends { computedAt: number }> {
  private readonly flight = new SingleFlight();
  private readonly gate: FairGate;

  constructor(
    private readonly deps: KeptCopiesDeps,
    private readonly options: KeptCopiesOptions<Copy>
  ) {
    this.gate = new FairGate({ max: options.concurrency, maxPerClient: options.concurrency, maxWaiting: 0, maxWaitingPerClient: 0 });
  }

  /**
   * The copy under `key`: the kept one when it is younger than `ttlS`, else a fresh one from `read` (which
   * returns every copy one read gives, by key, and the caller names the flight those requests share).
   * Null when there is no copy to serve at all.
   */
  public async serve(key: string, ttlS: number, flightKey: string, describe: Record<string, unknown>, read: () => Promise<Map<string, Copy>>): Promise<Copy | null> {
    const kept = await this.readCopy(key);
    if (kept && this.deps.now() - kept.computedAt < ttlS * 1000) return kept;
    const fresh = await this.flight.run(flightKey, () => this.refresh(describe, read));
    return fresh?.get(key) ?? kept;
  }

  /** One read, if a slot is free: the copies it makes are kept in Redis. Null when no slot is free or the read fails. */
  private async refresh(describe: Record<string, unknown>, read: () => Promise<Map<string, Copy>>): Promise<Map<string, Copy> | null> {
    const release = this.gate.tryAcquire('kept-copies');
    if (!release) return null;
    try {
      const copies = await read();
      await Promise.all([...copies].map(([key, copy]) => this.deps.cache.set(key, JSON.stringify(copy), this.options.keepS)));
      return copies;
    } catch (error) {
      logDeduplicator.warn(this.options.failure, { ...describe, error: error instanceof Error ? error.message : String(error) });
      return null;
    } finally {
      release();
    }
  }

  /** The copy in Redis, or null when there is none or it does not match its shape. */
  private async readCopy(key: string): Promise<Copy | null> {
    const raw = await this.deps.cache.get(key);
    if (!raw) return null;
    try {
      return this.options.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }
}
