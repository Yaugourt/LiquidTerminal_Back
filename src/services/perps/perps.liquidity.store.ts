import {
  LIQUIDITY_ROW_KEEP_S,
  LIQUIDITY_TIER_KEEP_S,
  LIQUIDITY_TIER_KEY,
  liquidityRowKey,
} from '../../constants/perps.liquidity';
import {
  liquidityBookRowSchema,
  liquidityTierListSchema,
  type LiquidityBookRow,
  type LiquidityTierList,
} from '../../contracts/perps/liquidity';
import { redisService } from '../../core/redis.service';

/** What the loop and the answer read and write of the kept rows. Every one has the Redis implementation below; the tests give a fake. */
export interface LiquidityStore {
  /** The tier A list of the day, or null when none is kept (or it is not what this version writes). */
  readTier(): Promise<LiquidityTierList | null>;
  writeTier(list: LiquidityTierList): Promise<void>;
  /** The last read of each market in `ids`, by id; a market with none (or an unreadable one) is absent. */
  readRows(ids: readonly string[]): Promise<Map<string, LiquidityBookRow>>;
  writeRow(row: LiquidityBookRow): Promise<void>;
}

/** The last reads, one Redis key per market, kept a day: Hyperliquid or the loop being down shows the last pass with its time. */
export class RedisLiquidityStore implements LiquidityStore {
  public async readTier(): Promise<LiquidityTierList | null> {
    const raw = await redisService.get(LIQUIDITY_TIER_KEY);
    return raw === null ? null : parse(liquidityTierListSchema, raw);
  }

  public async writeTier(list: LiquidityTierList): Promise<void> {
    await redisService.set(LIQUIDITY_TIER_KEY, JSON.stringify(list), LIQUIDITY_TIER_KEEP_S);
  }

  public async readRows(ids: readonly string[]): Promise<Map<string, LiquidityBookRow>> {
    const rows = new Map<string, LiquidityBookRow>();
    if (ids.length === 0) return rows;
    const raws = await redisService.mget(ids.map(liquidityRowKey));
    if (!raws) return rows;
    ids.forEach((id, index) => {
      const raw = raws[index];
      const row = raw === null || raw === undefined ? null : parse(liquidityBookRowSchema, raw);
      if (row && row.id === id) rows.set(id, row);
    });
    return rows;
  }

  public async writeRow(row: LiquidityBookRow): Promise<void> {
    await redisService.set(liquidityRowKey(row.id), JSON.stringify(row), LIQUIDITY_ROW_KEEP_S);
  }
}

/** The value of a kept text, or null when it is not JSON or not the shape this version writes (an old copy is ignored, never half read). */
function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, raw: string): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
