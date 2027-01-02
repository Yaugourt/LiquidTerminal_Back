import { HIP4_CONTEXTS_MEMO_MS, HIP4_SPOT_RAW_AT_KEY, HIP4_SPOT_RAW_KEY } from '../../constants/hip4';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { SingleFlight } from '../../utils/singleFlight';
import { parseOutcomeContexts, type Hip4ContextsRead } from './hip4.contexts';

/**
 * The outcome contexts, read from the Redis copy the spot poller already keeps (`spot:raw_data`): no call of its own.
 * Read again at most every 30 seconds per process, one read in flight at a time. A read that fails serves the last one
 * held, and says nothing newer than it is.
 */
export class Hip4ContextsReader {
  private static instance: Hip4ContextsReader;

  private held: { read: Hip4ContextsRead | null; at: number } | null = null;
  private readonly flight = new SingleFlight();

  constructor(
    private readonly store: (key: string) => Promise<string | null> = (key) => redisService.get(key),
    private readonly now: () => number = Date.now
  ) {}

  public static getInstance(): Hip4ContextsReader {
    if (!Hip4ContextsReader.instance) Hip4ContextsReader.instance = new Hip4ContextsReader();
    return Hip4ContextsReader.instance;
  }

  /** The contexts and when the poller wrote them, or null when the copy holds none (or no time). */
  public get(): Promise<Hip4ContextsRead | null> {
    const held = this.held;
    const age = held ? this.now() - held.at : -1;
    if (held && age >= 0 && age < HIP4_CONTEXTS_MEMO_MS) return Promise.resolve(held.read);
    return this.flight.run('contexts', () => this.refresh());
  }

  private async refresh(): Promise<Hip4ContextsRead | null> {
    const now = this.now();
    try {
      const [raw, at] = await Promise.all([this.store(HIP4_SPOT_RAW_KEY), this.store(HIP4_SPOT_RAW_AT_KEY)]);
      const contexts = raw ? parseOutcomeContexts(JSON.parse(raw)) : null;
      const readAt = at ? Number(at) : NaN;
      // Contexts with no write time cannot be told stale from fresh: they are not served.
      const read = contexts && Number.isFinite(readAt) ? { contexts, readAt } : null;
      this.held = { read, at: now };
      return read;
    } catch (error) {
      logDeduplicator.warn('HIP-4 contexts: the spot poller copy could not be read, the last one is kept', { error: error instanceof Error ? error.message : String(error) });
      this.held = { read: this.held?.read ?? null, at: now };
      return this.held.read;
    }
  }
}
