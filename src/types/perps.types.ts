import type { PerpAssetContext, PerpMarket } from './market.types';
import type { Hip3UniverseMarket } from '../services/hip3/hip3-universe.core';

export type {
  DexSummary,
  GroupStats,
  MarketRow,
  PerpsRows,
  RankedList,
  WeightedStats,
} from '../contracts/perps/market-rows';

/** Hyperliquid's `metaAndAssetCtxs`, as `perp:raw_data` keeps it: the native universe and one context per entry, by position. */
export type NativePerpContexts = readonly [
  { readonly universe: readonly PerpMarket[] },
  readonly PerpAssetContext[],
];

/** The part of the HIP-3 universe snapshot the rows read. `Hip3UniverseSnapshot` fits. */
export interface Hip3UniverseInput {
  readonly markets: readonly Hip3UniverseMarket[];
  /** One line per DEX of `allPerpMetas`, halted ones included. */
  readonly dexes: ReadonlyArray<{ readonly dex: string }>;
}

/** What the rows are built from. Each source is null when no copy of it exists. */
export interface PerpsRowsInput {
  native: NativePerpContexts | null;
  hip3: Hip3UniverseInput | null;
  /**
   * The opening price of the first hourly candle of each market that has a
   * price line, by market id, with the hours the line spans: what `chg7d` is
   * measured from. Absent or without a market: that row's `chg7d` is null.
   */
  opens?: ReadonlyMap<string, { open: number; hours: number }> | null;
}

/** Thresholds and list sizes. Every field has a named default in `perps.rows.ts`. */
export interface PerpsRowsOptions {
  /** 24 h volume (dollars) a market needs to enter the price moves. */
  moveFloorUsd?: number;
  /** Open interest (dollars) a market needs to enter the funding lists. */
  fundingFloorUsd?: number;
}
