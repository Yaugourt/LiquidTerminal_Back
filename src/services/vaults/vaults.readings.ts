import { READ_KEEP_MS, READINGS_KEY } from '../../constants/vaults';
import { redisService } from '../../core/redis.service';
import type { VaultSummary } from './vaults.reading';

/** The readings of single vaults that the lists use: one field of one Redis hash per vault, written by the loop and by visits. */
export interface ReadingStore {
  all: () => Promise<Map<string, VaultSummary>>;
  put: (address: string, summary: VaultSummary) => Promise<void>;
  forget: (addresses: string[]) => Promise<void>;
}

export const redisReadings: ReadingStore = {
  all: async () => {
    const fields = await redisService.getClient().hgetall(READINGS_KEY);
    const readings = new Map<string, VaultSummary>();
    for (const [address, raw] of Object.entries(fields)) {
      try {
        const summary = JSON.parse(raw) as VaultSummary;
        if (typeof summary?.readAt === 'number' && typeof summary.value === 'number') readings.set(address, summary);
      } catch {
        // A field that cannot be read is a vault not read.
      }
    }
    return readings;
  },
  put: async (address, summary) => {
    const redis = redisService.getClient();
    await redis.hset(READINGS_KEY, address, JSON.stringify(summary));
    await redis.expire(READINGS_KEY, (2 * READ_KEEP_MS) / 1_000);
  },
  forget: async (addresses) => {
    if (addresses.length > 0) await redisService.getClient().hdel(READINGS_KEY, ...addresses);
  },
};

export const isKept = (summary: VaultSummary, now: number): boolean => now - summary.readAt <= READ_KEEP_MS;
