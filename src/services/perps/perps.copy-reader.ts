import type { z } from 'zod';
import { redisService } from '../../core/redis.service';
import { SingleFlight } from '../../utils/singleFlight';
import { logDeduplicator } from '../../utils/logDeduplicator';

/** What the reader leans on. Every one has a default; the tests give fakes. */
export interface CopyReaderDeps {
  cache: Pick<typeof redisService, 'get'>;
  now: () => number;
}

/**
 * One copy a loop keeps in Redis, read for the requests of a page: at most once every `memoMs` per process
 * however many requests come in (concurrent reads share one), and parsed only when the stored text changed.
 * A copy that is missing, unreadable or not the shape the loop writes is `null`: the page says "no copy".
 * Never an upstream call.
 */
export class CopyReader<T> {
  private readonly flight = new SingleFlight();
  private held: { at: number; raw: string | null; value: T | null } | null = null;

  constructor(
    private readonly key: string,
    private readonly schema: z.ZodType<T>,
    private readonly memoMs: number,
    private readonly deps: CopyReaderDeps = { cache: redisService, now: Date.now }
  ) {}

  public async get(): Promise<T | null> {
    const age = this.held ? this.deps.now() - this.held.at : -1;
    if (this.held && age >= 0 && age < this.memoMs) return this.held.value;
    return this.flight.run(this.key, () => this.read());
  }

  private async read(): Promise<T | null> {
    const at = this.deps.now();
    let raw: string | null;
    try {
      raw = await this.deps.cache.get(this.key);
    } catch (error) {
      logDeduplicator.warn('Perps copy could not be read', { key: this.key, error: error instanceof Error ? error.message : String(error) });
      return this.held?.value ?? null;
    }
    // Same text as the last read: the same value, no parse.
    if (this.held && this.held.raw === raw) {
      this.held = { ...this.held, at };
      return this.held.value;
    }
    this.held = { at, raw, value: raw ? this.parse(raw) : null };
    return this.held.value;
  }

  private parse(raw: string): T | null {
    try {
      const parsed = this.schema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
      logDeduplicator.warn('Perps copy is not what the loop writes, ignored', { key: this.key });
    } catch {
      logDeduplicator.warn('Perps copy could not be parsed, ignored', { key: this.key });
    }
    return null;
  }
}
