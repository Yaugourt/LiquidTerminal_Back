import { COPIES_TTL_S } from '../../constants/validators';
import { redisService } from '../../core/redis.service';
import type { Copy } from './validators.blocks';

/** The readings made one by one: one Redis hash, one field an address. */
export interface ReadingStore {
  all: <T extends { readAt: number }>(key: string) => Promise<Map<string, T>>;
  put: (key: string, address: string, reading: { readAt: number }) => Promise<void>;
  forget: (key: string, addresses: string[]) => Promise<void>;
}
export const redisReadings: ReadingStore = {
  all: async <T extends { readAt: number }>(key: string) => {
    const readings = new Map<string, T>();
    for (const [address, raw] of Object.entries(await redisService.getClient().hgetall(key))) {
      try {
        const reading = JSON.parse(raw) as T;
        if (typeof reading?.readAt === 'number') readings.set(address, reading);
      } catch {
        // A field that cannot be read is an address not read.
      }
    }
    return readings;
  },
  put: async (key, address, reading) => {
    const redis = redisService.getClient();
    await redis.hset(key, address, JSON.stringify(reading));
    await redis.expire(key, COPIES_TTL_S);
  },
  forget: async (key, addresses) => {
    if (addresses.length > 0) await redisService.getClient().hdel(key, ...addresses);
  },
};

export interface CopyStorage {
  load: (key: string) => Promise<string | null>;
  save: (key: string, value: string) => Promise<void>;
}
export const redisStorage: CopyStorage = {
  load: (key) => redisService.get(key),
  save: (key, value) => redisService.set(key, value),
};

/** A copy a poller keeps under two keys. The time is read FIRST: the value can then only be as new or newer, never older than dated. */
export async function pollerCopy<T>(storage: Pick<CopyStorage, 'load'>, atKey: string, key: string, read: (raw: unknown) => T): Promise<Copy<T> | null> {
  const readAt = Number((await storage.load(atKey)) ?? Number.NaN);
  const raw = Number.isFinite(readAt) ? await storage.load(key) : null;
  return raw ? { readAt, data: read(JSON.parse(raw)) } : null;
}
