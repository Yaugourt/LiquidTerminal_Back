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

/** The caps copy as the rows read it. */
export interface CapsInput {
  /** The cap of each HIP-3 market in dollars, by market id. Natives have none: Hyperliquid publishes no dollar cap for them. */
  caps: ReadonlyMap<string, number>;
  /** Full name of each HIP-3 DEX the caps read lists. */
  fullNames: ReadonlyMap<string, string>;
  /** Markets at their open interest cap, by id, over every DEX whose list was read. */
  atCap: ReadonlySet<string>;
  /** The DEX (`native` for the main one) whose at-cap list was read: a market of another DEX is neither at its cap nor below it, it is not known. */
  atCapDexes: ReadonlySet<string>;
}

/** The categories copy as the rows read it. */
export interface CategoriesInput {
  /** Lower-case category of each HIP-3 market, by market id. A market with no entry is in the `other` bucket. */
  categories: ReadonlyMap<string, string>;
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
  /** The open interest caps and at-cap lists. Absent: every cap field of every row is null. */
  caps?: CapsInput | null;
  /** The category of every HIP-3 market. Absent: a HIP-3 row's category is null (not known), never a guess. */
  categories?: CategoriesInput | null;
}

/** Thresholds and list sizes. Every field has a named default in `perps.rows.ts`. */
export interface PerpsRowsOptions {
  /** 24 h volume (dollars) a market needs to enter the price moves. */
  moveFloorUsd?: number;
  /** Open interest (dollars) a market needs to enter the funding lists. */
  fundingFloorUsd?: number;
}
