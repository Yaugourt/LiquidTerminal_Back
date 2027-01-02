import { redisService } from '../core/redis.service';
import { logDeduplicator } from './logDeduplicator';
import { SingleFlight } from './singleFlight';

/** What a reader of one loop's copy is made of. */
export interface CopyReaderConfig<TView> {
  /** The section a log line names (`HIP-3`, `HIP-4`). */
  section: string;
  /** What a log line calls the copy. */
  name: string;
  key: string;
  /** The copy in Redis is read again at most this often per process (ms). */
  memoMs: number;
  /** How long the loop's copy stays in Redis (s): a view held while Redis fails is dropped once its copy would have left. */
  redisTtlS: number;
  /** The view of what Redis holds, or null when it is not what the loop writes. */
  parse: (raw: unknown) => TView | null;
  /** When the copy was read upstream, epoch ms. */
  readAtOf: (view: TView) => number;
}

/**
 * The copy a section's loop keeps in Redis, as the routes read it (never the upstream, never a call), read again at
 * most every `memoMs` per process however many requests ask, one read in flight at a time. A read that fails serves
 * the view held until the copy it came from would have left Redis; a copy that is not what this version writes is
 * ignored with a warning. Shared by the HIP-3 and HIP-4 sections.
 */
export class CopyReader<TView> {
  private held: { view: TView | null; at: number } | null = null;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly config: CopyReaderConfig<TView>,
    private readonly store: (key: string) => Promise<string | null> = (key) => redisService.get(key),
    private readonly now: () => number = Date.now
  ) {}

  /** The view of the copy, or null when there is none (the loop has not read yet, or not for the copy's whole life in Redis). */
  public get(): Promise<TView | null> {
    const held = this.held;
    const age = held ? this.now() - held.at : -1;
    if (held && age >= 0 && age < this.config.memoMs) return Promise.resolve(held.view);
    return this.flight.run(this.config.key, () => this.refresh());
  }

  private async refresh(): Promise<TView | null> {
    const now = this.now();
    let raw: string | null;
    try {
      raw = await this.store(this.config.key);
    } catch {
      // Redis cannot be read: what is held stands while the copy it came from would still be in Redis.
      const view = this.held?.view && now - this.config.readAtOf(this.held.view) <= this.config.redisTtlS * 1000 ? this.held.view : null;
      this.held = { view, at: now };
      return view;
    }
    const view = this.parse(raw);
    this.held = { view, at: now };
    return view;
  }

  private parse(raw: string | null): TView | null {
    if (!raw) return null;
    try {
      const view = this.config.parse(JSON.parse(raw));
      if (view) return view;
      logDeduplicator.warn(`${this.config.section} ${this.config.name}: the copy in Redis is not what the loop writes, ignored`);
    } catch {
      logDeduplicator.warn(`${this.config.section} ${this.config.name}: the copy in Redis could not be parsed, ignored`);
    }
    return null;
  }
}
