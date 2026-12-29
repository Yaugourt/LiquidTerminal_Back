import { redisService } from '../core/redis.service';

export interface StrictStorage {
  load: (key: string) => Promise<string | null>;
  save: (key: string, value: string) => Promise<void>;
}
/**
 * Redis without the soft failures of `redisService.get` and `set` (a miss, nothing written): an error is thrown, so a paid
 * read never takes an unreachable store for an empty one and starts over.
 */
export const strictRedis: StrictStorage = {
  load: (key) => redisService.getClient().get(key),
  save: async (key, value) => {
    await redisService.getClient().set(key, value);
  },
};
