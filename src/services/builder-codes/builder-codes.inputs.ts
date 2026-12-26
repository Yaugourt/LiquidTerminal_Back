import { z } from 'zod';
import { HypeDexerBuildersIndexerClient } from '../../clients/hypedexer/rest/builders/builders-indexer.client';
import { cacheService } from '../../core/cache.service';
import {
  BUILDER_CODES_INPUT_TTL_S,
  BUILDER_CODES_KEY,
  BUILDER_CODES_LAST_COPY_KEEP_S,
  BUILDER_CODES_SORTS,
  type BuilderCodesSort,
  type BuilderCodesWindow,
} from '../../constants/builder-codes';
import { logDeduplicator } from '../../utils/logDeduplicator';

/*
 * The reads of the data indexer the Builder codes routes are made of. Each read is checked against the shape below the
 * moment it comes back (a read that does not fit is a failed read, never half a figure), dated with the time it came
 * back, and kept in Redis a minute with its last copy an hour: a failed read serves the last copy with its own old time,
 * so a block can say how old its figures are.
 */

const count = z.number().int().nonnegative();
const amount = z.number().finite();

const metricsSchema = z.object({
  fillCount: count,
  totalVolume: amount,
  totalFees: amount,
  totalBuilderFees: amount,
  uniqueBuilders: count.optional(),
  uniqueUsers: count,
  uniqueCoins: count.optional(),
});

/** Changes in percent; null when the previous period was zero. */
const variationsSchema = z
  .object({
    fillCountPct: amount.nullable(),
    totalVolumePct: amount.nullable(),
    totalFeesPct: amount.nullable(),
    totalBuilderFeesPct: amount.nullable(),
    uniqueBuildersPct: amount.nullable(),
    uniqueUsersPct: amount.nullable(),
  })
  .partial();

const windowStatsSchema = z.object({
  current: metricsSchema,
  previous: metricsSchema.partial().nullable().optional(),
  variations: variationsSchema.nullable().optional(),
});
export type WindowStats = z.infer<typeof windowStatsSchema>;

/** `/builders/stats/all-timeframes`: the totals of every window in one answer. */
export const statsAllSchema = z.object({ '1h': windowStatsSchema, '24h': windowStatsSchema, '7d': windowStatsSchema, '30d': windowStatsSchema });
export type StatsAll = z.infer<typeof statsAllSchema>;

/** A row of `/builders/top`. `builderName` is the registered code, a string or null (an object has been seen on old rows: read as no name). */
export const topRowSchema = z.object({
  builder: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  builderName: z.unknown().optional(),
  fillCount: count,
  totalVolume: amount,
  totalFees: amount,
  totalBuilderFees: amount,
  uniqueUsers: count,
  uniqueCoins: count,
});
export type TopRow = z.infer<typeof topRowSchema>;

/** The data source wraps a list in `data` or `builders`, or answers it bare. */
function listOf(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    for (const key of ['builders', 'data', 'items']) {
      const inner = (raw as Record<string, unknown>)[key];
      if (Array.isArray(inner)) return inner;
    }
  }
  return raw;
}

/** The totals answer, unwrapped from a `data` key when the source left one. */
function statsOf(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !('24h' in raw) && 'data' in raw) return (raw as { data: unknown }).data;
  return raw;
}

const coinRowSchema = z.object({ coin: z.string(), fillCount: count, totalVolume: amount, totalFees: amount, totalBuilderFees: amount, uniqueUsers: count });

/** `/builders/:address/stats?timeframe=`: one builder over one window, with its markets. An unknown address answers zeros. */
export const builderStatsSchema = z.object({
  builder: z.string(),
  builderName: z.unknown().optional(),
  current: metricsSchema,
  previous: metricsSchema.partial().nullable().optional(),
  variations: variationsSchema.nullable().optional(),
  coinBreakdown: z.array(coinRowSchema).optional(),
});
export type BuilderStats = z.infer<typeof builderStatsSchema>;

/** A row of `/builders/:address/users`: one wallet that traded through the builder. */
export const builderUserSchema = z.object({ user: z.string(), fillCount: count, totalVolume: amount, totalFees: amount, totalBuilderFees: amount, uniqueCoins: count });
export type BuilderUser = z.infer<typeof builderUserSchema>;

export const parseBuilderStats = (raw: unknown): BuilderStats => builderStatsSchema.parse(statsOf(raw));
export const parseBuilderUsers = (raw: unknown): BuilderUser[] => z.array(builderUserSchema).parse(listOf(raw));

export const parseStatsAll = (raw: unknown): StatsAll => statsAllSchema.parse(statsOf(raw));
export const parseTop = (raw: unknown): TopRow[] => z.array(topRowSchema).parse(listOf(raw));

/** A read with the time it came back. */
export interface Stamped<T> {
  readAt: number;
  value: T;
}

/** What the routes read: the totals of the four windows, and a ranking by window, sort and length. */
export interface BuilderCodesInputs {
  statsAll: () => Promise<Stamped<StatsAll> | null>;
  top: (window: BuilderCodesWindow, sort: BuilderCodesSort, limit: number) => Promise<Stamped<TopRow[]> | null>;
  /** One builder over one window (optional so the Overview and Builders fakes need not give it). */
  builder?: (address: string, window: BuilderCodesWindow) => Promise<Stamped<BuilderStats> | null>;
  builderUsers?: (address: string, window: BuilderCodesWindow, limit: number) => Promise<Stamped<BuilderUser[]> | null>;
}

/** One read kept a minute (its last copy an hour); null when it fails and no copy is kept. */
async function kept<T>(key: string, read: () => Promise<T>, what: string): Promise<Stamped<T> | null> {
  try {
    return await cacheService.getOrSet<Stamped<T>>(key, async () => ({ value: await read(), readAt: Date.now() }), BUILDER_CODES_INPUT_TTL_S, {
      lastCopyKeepS: BUILDER_CODES_LAST_COPY_KEEP_S,
    });
  } catch (error) {
    logDeduplicator.warn('Builder codes: a read of the data indexer failed and no copy is kept', { what, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** The inputs from the data indexer, through the builders client and the cache. */
export function indexerInputs(): BuilderCodesInputs {
  const client = HypeDexerBuildersIndexerClient.getInstance();
  return {
    statsAll: () => kept(BUILDER_CODES_KEY.statsAll, async () => parseStatsAll(await client.getStatsAllTimeframes()), 'stats/all-timeframes'),
    top: (window, sort, limit) =>
      kept(BUILDER_CODES_KEY.top(window, sort, limit), async () => parseTop(await client.getTopBuilders({ timeframe: window, sort: BUILDER_CODES_SORTS[sort], limit })), `top ${window} ${sort} ${limit}`),
    builder: (address, window) => kept(BUILDER_CODES_KEY.builder(address, window), async () => parseBuilderStats(await client.getBuilderStats(address, { timeframe: window })), `builder ${window}`),
    builderUsers: (address, window, limit) =>
      kept(BUILDER_CODES_KEY.users(address, window, limit), async () => parseBuilderUsers(await client.getBuilderUsers(address, { timeframe: window, limit })), `builder users ${window} ${limit}`),
  };
}
