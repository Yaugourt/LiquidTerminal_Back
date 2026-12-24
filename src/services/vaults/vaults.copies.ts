import { FIRST_READ_WAIT_MS, RETRY_AFTER_MS, RETRY_REFUSED_MS, type Cadence } from '../../constants/vaults';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import type { Copy } from './vaults.blocks';

/** A read that did not start for want of Hyperliquid weight: nothing failed, it is tried again soon. */
export class ReadRefusedError extends Error {
  constructor() {
    super('No Hyperliquid weight to spare');
    this.name = 'ReadRefusedError';
  }
}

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

/** Keys whose last failure is remembered, at most: any vault can be asked for. */
const MAX_REMEMBERED = 1_000;

/**
 * Copies in Redis renewed by the request that needs them: one older than its cadence is answered as it is while ONE renewal
 * runs; one that is missing or past its limit is waited for, 8 seconds at most. A failed renewal keeps the copy, with its
 * date, and is tried again after 30 seconds (10 when it was refused for want of weight).
 */
export class RenewedCopies {
  private readonly inFlight = new Map<string, Promise<Copy<unknown> | null>>();
  private readonly retry = new Map<string, { at: number; refused: boolean }>();

  constructor(
    private readonly storage: CopyStorage,
    private readonly now: () => number
  ) {}

  /** Was the last read of this key refused for want of weight? */
  public refused(key: string): boolean {
    return this.retry.get(key)?.refused === true;
  }

  public async get<T>(key: string, cadence: Cadence, ttlS: number, read: (previous: Copy<T> | null) => Promise<T>): Promise<Copy<T> | null> {
    let copy: Copy<T> | null = null;
    try {
      copy = parsedCopy<T>(await this.storage.load(key));
    } catch (error) {
      logDeduplicator.warn('Vaults section: a copy could not be loaded', { error: error instanceof Error ? error.message : String(error) });
    }
    const now = this.now();
    if (copy && now - copy.readAt < cadence.everyMs) return copy;
    if (now < (this.retry.get(key)?.at ?? 0)) return copy;
    const renewal = this.renew(key, copy, ttlS, read);
    if (copy && now - copy.readAt <= cadence.staleMs) return copy;
    return (await within(renewal, FIRST_READ_WAIT_MS)) ?? copy;
  }

  private renew<T>(key: string, previous: Copy<T> | null, ttlS: number, read: (previous: Copy<T> | null) => Promise<T>): Promise<Copy<T> | null> {
    const running = this.inFlight.get(key) as Promise<Copy<T> | null> | undefined;
    if (running) return running;
    const run = (async () => {
      try {
        // The time the read STARTED: a figure is never dated later than it was true.
        const readAt = this.now();
        const copy: Copy<T> = { readAt, data: await read(previous) };
        this.retry.delete(key);
        await this.storage.save(key, JSON.stringify(copy), ttlS);
        return copy;
      } catch (error) {
        const refused = error instanceof ReadRefusedError;
        if (this.retry.size >= MAX_REMEMBERED) this.retry.clear();
        this.retry.set(key, { at: this.now() + (refused ? RETRY_REFUSED_MS : RETRY_AFTER_MS), refused });
        if (!refused) logDeduplicator.warn('Vaults section: a read failed', { error: error instanceof Error ? error.message : String(error) });
        return previous;
      }
    })().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, run);
    return run;
  }
}
