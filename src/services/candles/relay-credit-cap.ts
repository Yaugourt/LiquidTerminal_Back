import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';

/*
 * A ceiling on the HypeDexer credits the candles of a page may spend on the data indexer's relay in one UTC day,
 * counted in Redis so that it holds across instances and restarts. It bounds abuse: past it the candles are still read,
 * from Hyperliquid, as when the relay fails.
 */

/** A day's counter outlives its day by one, for whoever looks. */
const KEY_TTL_S = 2 * 24 * 60 * 60;

/** The Redis commands the counter needs. */
export interface CreditCounterStore {
  incrby(key: string, by: number): Promise<number>;
  decrby(key: string, by: number): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
}

/** The most a `candleSnapshot` of this span can be billed: 2 credits plus 1 per 10 candles asked. */
export function candleSnapshotCredits(startTime: number, endTime: number, intervalMs: number): number {
  const candles = Math.floor((endTime - startTime) / intervalMs) + 1;
  return 2 + Math.ceil(candles / 10);
}

/**
 * Takes `credits` from the day's allowance, `false` when they do not fit in it (nothing is then counted). With
 * `perDay` 0 nothing fits. Nor does anything while Redis cannot be reached: the cap bounds a spending, and the copies that
 * spare reads are in Redis too. The count is tried once, never again for the same read.
 */
export function relayCreditCap(
  keyPrefix: string,
  perDay: number,
  now: () => number = Date.now,
  store: () => CreditCounterStore = () => redisService.getClient()
): (credits: number) => Promise<boolean> {
  return async (credits) => {
    if (credits > perDay) return false;
    const key = `${keyPrefix}${new Date(now()).toISOString().slice(0, 10)}`;
    try {
      const counter = store();
      const total = await counter.incrby(key, credits);
      if (total === credits) await counter.expire(key, KEY_TTL_S);
      if (total <= perDay) return true;
      await counter.decrby(key, credits);
      return false;
    } catch (error) {
      logDeduplicator.warn('Candle relay credits: the day could not be counted', { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };
}
