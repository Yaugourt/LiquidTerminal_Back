import { redisService } from '../../../core/redis.service';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import type { NativePerpContexts } from '../../../types/perps.types';

/** Hyperliquid's `metaAndAssetCtxs` as the perp poller last wrote it: `[{ universe }, contexts]`, no TTL. */
export const PERP_RAW_KEY = 'perp:raw_data';
/** When that copy was written (epoch ms, as text). Written with the copy at every flush. */
export const PERP_RAW_AT_KEY = 'perp:raw_data:updated_at';

/** The native perp contexts as kept, and when they were written. */
export interface PerpContextsCopy {
  contexts: NativePerpContexts;
  /** Epoch ms of the write; null when the copy has no time (written before the time key existed). */
  at: number | null;
}

/**
 * The copy of the native contexts in Redis, read as it is: never an upstream
 * call, unlike the client's `getMetaAndAssetCtxsRaw`, which fetches when the
 * key is empty. Null when there is no copy, Redis cannot be read, or the copy
 * is not what the poller writes.
 */
export async function readPerpContextsCopy(): Promise<PerpContextsCopy | null> {
  const stored = await redisService.mget([PERP_RAW_KEY, PERP_RAW_AT_KEY]);
  const raw = stored?.[0];
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isContexts(parsed)) {
      logDeduplicator.warn('Perp contexts copy is not [meta, contexts], ignored');
      return null;
    }
    const at = Number(stored?.[1]);
    return { contexts: parsed, at: Number.isFinite(at) && at > 0 ? at : null };
  } catch (error) {
    logDeduplicator.warn('Perp contexts copy could not be parsed, ignored', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function isContexts(value: unknown): value is NativePerpContexts {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [meta, contexts] = value as [unknown, unknown];
  return (
    typeof meta === 'object' && meta !== null && Array.isArray((meta as { universe?: unknown }).universe) && Array.isArray(contexts)
  );
}
