import {
  PERPS_LIQUIDITY_COST_ACTIVE_S,
  PERPS_LIQUIDITY_COST_IDLE_S,
  PERPS_LIQUIDITY_COST_VIEW_KEY,
} from '../../constants/perps.liquidity';
import { enabledOnlyIfTrueEnv } from '../../utils/env';
import { effectiveTier, resolveTierList } from './perps.liquidity';
import { PerpsLiquidityService } from './perps.liquidity.service';
import { RedisLiquidityStore, type LiquidityStore } from './perps.liquidity.store';
import { selectMarkets } from './perps.ordercost';
import { PerpsOrderCostService, type OrderCostConfig, type OrderCostDeps } from './perps.ordercost.service';
import { PerpsSnapshotService } from './perps.snapshot.service';

/**
 * Whether the paid order-cost read of the extra tier A markets is on: only the exact word `true` turns it on, and the
 * page must be on too. Off by default: each market is one HypeDexer call (3 credits) and a pass reads 40 of them.
 */
export function extendedCostEnabled(): boolean {
  return PerpsLiquidityService.enabled() && enabledOnlyIfTrueEnv('PERPS_LIQUIDITY_COST_EXTENDED_ENABLED');
}

/** The order-cost view of the Liquidity tab: the same service as the Overview's, a view of its own, computed only while watched. */
export const EXTENDED_COST_CONFIG: OrderCostConfig = {
  label: 'Perps liquidity cost',
  viewKey: PERPS_LIQUIDITY_COST_VIEW_KEY,
  activeS: PERPS_LIQUIDITY_COST_ACTIVE_S,
  idleS: PERPS_LIQUIDITY_COST_IDLE_S,
  enabled: extendedCostEnabled,
};

/**
 * The tier A markets that the Overview's order-cost view does not price (its eight largest by volume), in tier A's
 * order. The tier list is the one the books loop keeps for the day (made again from the market rows when none is kept).
 */
export function extendedMarkets(store: LiquidityStore = new RedisLiquidityStore(), snapshots: Pick<PerpsSnapshotService, 'get'> = PerpsSnapshotService.getInstance(), now: () => number = Date.now): OrderCostDeps['markets'] {
  return async () => {
    const snapshot = await snapshots.get();
    if (!snapshot) return [];
    const rows = snapshot.perps.rows;
    const { list } = resolveTierList(rows, await store.readTier().catch(() => null), now());
    const priced = new Set(selectMarkets(rows).map((market) => market.id));
    const dexOf = new Map(rows.map((row) => [row.id, row.dex]));
    return effectiveTier(list, rows)
      .filter((id) => !priced.has(id))
      .map((id) => ({ id, dex: dexOf.get(id) ?? null }));
  };
}

let instance: PerpsOrderCostService | null = null;

/** The extended view's service (one per process). It reads through the same upstream clients, the same row builder and the same weight gate as the Overview's. */
export function extendedOrderCost(): PerpsOrderCostService {
  instance ??= PerpsOrderCostService.extended(extendedMarkets(), EXTENDED_COST_CONFIG);
  return instance;
}
