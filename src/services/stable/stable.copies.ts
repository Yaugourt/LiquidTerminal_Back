import { FIRST_READ_WAIT_MS, RETRY_AFTER_MS, RETRY_REFUSED_MS, SETTLE_MS, UNFINISHED_RETRY_MS, type Cadence } from '../../constants/stable';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';

/** What was read and when. */
export interface Copy<T> {
  readAt: number;
  data: T;
}

/** A read that did not start for want of request budget: nothing failed, it is tried again soon. */
export class ReadRefusedError extends Error {
  constructor() {
    super('No request budget to spare');
    this.name = 'ReadRefusedError';
  }
}

/**
 * True for a read that was not sent: refused here, or by the backend's cap on Hyperliquid's weight (known by its code, the
 * cap being its own module). It says nothing of the figure, so it never replaces one with "not read".
 */
export const isRefusal = (error: unknown): boolean => error instanceof ReadRefusedError || (error as { code?: unknown } | null)?.code === 'HYPERLIQUID_BUDGET';

export interface CopyStorage {
  load: (key: string) => Promise<string | null>;
  save: (key: string, value: string, ttlS?: number) => Promise<void>;
}
export const redisStorage: CopyStorage = {
  load: (key) => redisService.get(key),
  save: (key, value, ttlS) => redisService.set(key, value, ttlS),
};

export function parsedCopy<T>(raw: string | null): Copy<T> | null {
  if (!raw) return null;
  try {
    const copy = JSON.parse(raw) as Copy<T> | null;
    return typeof copy?.readAt === 'number' && copy.data !== undefined ? copy : null;
  } catch {
    return null;
  }
}

/** When a copy read at `readAt` is due again. */
export function dueAt(readAt: number, { everyMs, alignMs }: Cadence): number {
  if (alignMs === undefined) return readAt + everyMs;
  return (Math.floor((readAt - SETTLE_MS) / alignMs) + 1) * alignMs + SETTLE_MS;
}
export const isDue = (readAt: number, cadence: Cadence, now: number): boolean => now >= dueAt(readAt, cadence);

/** Resolves null after `ms` when the promise has not settled; the timer never outlives it. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ReadRule<T> {
  key: string;
  cadence: Cadence;
  ttlS: number;
  read: (previous: Copy<T> | null) => Promise<T>;
  /** False: the copy holds a part of what was asked, and a request 25 seconds later goes on reading. */
  complete?: (data: T) => boolean;
  /** Left aside this long after a refusal: 10 seconds, or none for a reader that asks a place of its own process. */
  refusedMs?: number;
}

/**
 * Copies in Redis renewed by the request that needs them: one that is due is answered as it is while ONE renewal runs; one
 * that is missing or past its limit is waited for, 8 seconds at most. A failed renewal keeps the copy, with its date, and is
 * tried again after 30 seconds (10 when it was refused for want of budget). Nobody looking: nothing is read.
 */
export class RenewedCopies {
  private readonly inFlight = new Map<string, Promise<Copy<unknown> | null>>();
  private readonly retryAt = new Map<string, number>();

  constructor(
    private readonly storage: CopyStorage,
    private readonly now: () => number
  ) {}

  public async get<T>(rule: ReadRule<T>): Promise<Copy<T> | null> {
    const { key, cadence, complete = () => true } = rule;
    let copy: Copy<T> | null = null;
    try {
      copy = parsedCopy<T>(await this.storage.load(key));
    } catch (error) {
      logDeduplicator.warn('Stablecoins section: a copy could not be loaded', { error: error instanceof Error ? error.message : String(error) });
    }
    const now = this.now();
    if (copy && complete(copy.data) && !isDue(copy.readAt, cadence, now)) return copy;
    if (now < (this.retryAt.get(key) ?? 0)) return copy;
    const renewal = this.renew(rule, copy);
    // An unfinished copy is not waited for: its reads are spread over several requests.
    if (copy && (!complete(copy.data) || now - copy.readAt <= cadence.staleMs)) return copy;
    return (await within(renewal, FIRST_READ_WAIT_MS)) ?? copy;
  }

  private renew<T>({ key, ttlS, read, complete = () => true, refusedMs = RETRY_REFUSED_MS }: ReadRule<T>, previous: Copy<T> | null): Promise<Copy<T> | null> {
    const running = this.inFlight.get(key) as Promise<Copy<T> | null> | undefined;
    if (running) return running;
    const run = (async () => {
      try {
        // The time the read STARTED: a figure is never dated later than it was true.
        const readAt = this.now();
        const copy: Copy<T> = { readAt, data: await read(previous) };
        if (complete(copy.data)) this.retryAt.delete(key);
        else this.retryAt.set(key, this.now() + UNFINISHED_RETRY_MS);
        await this.storage.save(key, JSON.stringify(copy), ttlS);
        return copy;
      } catch (error) {
        const refused = isRefusal(error);
        this.retryAt.set(key, this.now() + (refused ? refusedMs : RETRY_AFTER_MS));
        if (!refused) logDeduplicator.warn('Stablecoins section: a read failed', { key, error: error instanceof Error ? error.message : String(error) });
        return previous;
      }
    })().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, run);
    return run;
  }
}
