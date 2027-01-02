import { z } from 'zod';
import { hourlyCoverageSchema, hourlyGapSchema } from './hourly';
import { perSizeSchema } from './order-cost';
import { blockSchema } from './overview';
import { referenceSourceSchema } from './reference';

/**
 * What `GET /perps/liquidity` and `GET /perps/liquidity/history` answer inside the standard
 * `{ success: true, data }` envelope: the figures of the Liquidity tab of the Perpetuals section.
 *
 * Units: prices in dollars, depth in dollars, spreads, costs and distances in basis points (1 bp = 0.01 %),
 * `imbalance` a fraction from -1 (all asks) to 1 (all bids), times epoch milliseconds. A figure that cannot be
 * known is `null`, never 0 (a true zero stays 0).
 *
 * What a depth is. Hyperliquid answers 20 levels a side, so a book reaches only a few basis points from the mid on
 * the busiest markets. The page therefore reads up to three books of a market, the exact one and one or two whose
 * levels are buckets of a price range (`nSigFigs`), and takes each band and side from the FINEST book that reaches
 * it on that side. `book` says which. From the exact book the figure is exact (`upperUsd` equals `usd`). From a
 * bucket book `usd` is a LOWER BOUND: a bucket is counted whole only when its label, the edge of the bucket
 * farthest from the mid, is inside the band, so every order counted is inside the band; a bucket whose label is
 * outside the band but whose range reaches into it is left out of `usd` and put into `upperUsd`. The true depth is
 * between the two. A band that no book reaches on a side is `null` with a reason.
 */

const nullableNumber = z.number().nullable();
const count = z.number().int();

/** The books a depth is read from, finest first: the exact book, then buckets of 2 or 5 units of the fifth figure, of the fourth, of the third. */
export const liquidityBookGrainSchema = z.enum(['default', 's5m2', 's5m5', 's4', 's3']);
export type LiquidityBookGrain = z.infer<typeof liquidityBookGrainSchema>;

/** Tier A is read every 5 minutes, every other market once an hour. */
export const liquidityTierSchema = z.enum(['A', 'rest']);
export type LiquidityTier = z.infer<typeof liquidityTierSchema>;

/** One side of one band. All three are null together when no book reaches the band on that side. */
export const liquiditySideSchema = z.object({
  /** Dollars resting within the band: exact when `book` is `default`, a lower bound otherwise. */
  usd: nullableNumber,
  /** The same plus the buckets that straddle the band's edge: the most the side can hold within the band. */
  upperUsd: nullableNumber,
  book: liquidityBookGrainSchema.nullable(),
});
export type LiquiditySide = z.infer<typeof liquiditySideSchema>;

/** One band, both sides. `totalUsd` and `imbalance` need both sides. */
export const liquidityBandSchema = z.object({
  bid: liquiditySideSchema,
  ask: liquiditySideSchema,
  totalUsd: nullableNumber,
  /** (bid - ask) / (bid + ask). Null when a side is, or when both are 0. */
  imbalance: nullableNumber,
  /** Why a side is null: the band is further out than the books read reach, or the book has no mid. Null when both sides are there. */
  reason: z.string().nullable(),
});
export type LiquidityBand = z.infer<typeof liquidityBandSchema>;

/** The three bands, keyed by their distance from the mid in basis points. */
export const liquidityBandsSchema = z.object({ '10': liquidityBandSchema, '50': liquidityBandSchema, '100': liquidityBandSchema });
export type LiquidityBands = z.infer<typeof liquidityBandsSchema>;

/**
 * What one read of a market keeps, in Redis (`perps:liquidity:row:<market>:v1`): the exact book's mid and spread,
 * the bands, and when. Nothing here depends on the market snapshot, so a row is valid on its own.
 */
export const liquidityBookRowSchema = z.object({
  id: z.string(),
  tier: liquidityTierSchema,
  /** (best bid + best ask) / 2 of the exact book. Null when the book has no two sides. */
  midPx: nullableNumber,
  /** (best ask - best bid) / mid, in basis points, from the exact book (a bucket book's spread is overstated and is never used). */
  spreadBp: nullableNumber,
  bands: liquidityBandsSchema,
  /** Machine codes: the book was empty, one-sided or not valid. Empty for a normal book. */
  reasons: z.array(z.string()),
  /** Hyperliquid's own time of the exact book. */
  bookTimeMs: count.nullable(),
  /** How many `l2Book` calls the read took (1 to 3). */
  calls: count,
  /** When the read was made (the moment its last call was answered). */
  readAt: count,
  /**
   * Who answered the books: written only when every call of the read was the data indexer's relay (`hypedexer`). A row with
   * none is Hyperliquid's own answer, which includes a read of which any call fell back to Hyperliquid and every row kept
   * before the relay was wired. It is not part of a row of the page's answer: the block's `source` carries it.
   */
  source: referenceSourceSchema.optional(),
});
export type LiquidityBookRow = z.infer<typeof liquidityBookRowSchema>;

/** What the tier A list keeps: the UTC day it was made for and the markets, order-cost markets first. */
export const liquidityTierListSchema = z.object({ day: z.string(), ids: z.array(z.string()) });
export type LiquidityTierList = z.infer<typeof liquidityTierListSchema>;

/** The orders the page ranks by. */
export const liquiditySortSchema = z.enum(['depth50', 'spread', 'cost100k']);
export type LiquiditySort = z.infer<typeof liquiditySortSchema>;

/** `top` is tier A, `all` every market that has a read. */
export const liquidityScopeSchema = z.enum(['top', 'all']);
export type LiquidityScope = z.infer<typeof liquidityScopeSchema>;

/** A row as the page gets it: the stored read, the market's name and DEX, whether it is old, and its rank. */
export const liquidityRowSchema = liquidityBookRowSchema.omit({ source: true }).extend({
  name: z.string(),
  dex: z.string().nullable(),
  /** The read is older than two periods of its tier: Hyperliquid or the loop is behind for this market. */
  stale: z.boolean(),
  /** Position among the rows that have the sorted figure (1 = best: deepest, tightest, cheapest). Null when the row has none. */
  rank: count.nullable(),
});
export type LiquidityRow = z.infer<typeof liquidityRowSchema>;

/** L1: the markets, sorted, each with its depth, spread and mid. */
export const liquidityRowsSchema = z.object({
  scope: liquidityScopeSchema,
  sort: liquiditySortSchema,
  /** The bands' distances, in basis points. */
  bandsBp: z.tuple([z.literal(10), z.literal(50), z.literal(100)]),
  /** Markets the scope names (tier A, or every market of the snapshot) and how many of them have a read. */
  markets: count,
  withRead: count,
  /** Sorted by `sort`, rows without the figure last, ties by id. */
  rows: z.array(liquidityRowSchema),
});
export type LiquidityRows = z.infer<typeof liquidityRowsSchema>;

/** Sums and the median spread of one group of rows (a DEX, or the whole scope). */
export const liquidityGroupSchema = z.object({
  /** `native`, a HIP-3 DEX's name, or `all`. */
  key: z.string(),
  markets: count,
  /** Median of the spreads (bp) of the markets that have one. */
  medianSpreadBp: nullableNumber,
  /** Sum of the depth within each band over the markets that have BOTH sides of it: a sum of lower bounds when a book is aggregated. */
  depthUsd: z.object({ '10': nullableNumber, '50': nullableNumber, '100': nullableNumber }),
  /** How many markets entered each sum. */
  depthMarkets: z.object({ '10': count, '50': count, '100': count }),
});
export type LiquidityGroup = z.infer<typeof liquidityGroupSchema>;

/** L2: the aggregates of the rows of the scope. */
export const liquidityGroupsSchema = z.object({
  scope: liquidityScopeSchema,
  total: liquidityGroupSchema,
  /** `native` first, then the HIP-3 DEX, most markets first. */
  byDex: z.array(liquidityGroupSchema),
});
export type LiquidityGroups = z.infer<typeof liquidityGroupsSchema>;

/** One market's cost of a market order, or why it has none. */
export const liquidityCostRowSchema = z.object({
  id: z.string(),
  /** Basis points against the mid, the mean of a buy and a sell (the provider's figure is not sided). Null with a `reason`: never 0. */
  costBps: perSizeSchema.nullable(),
  /** Percent of the hour's minutes in which the recorded book could fill the order. */
  measurablePct: perSizeSchema.nullable(),
  source: z.enum(['hypedexer', 'hyperliquid']).nullable(),
  /** When the figures were read upstream. */
  readAt: count.nullable(),
  stale: z.boolean(),
  /** `LIQUIDITY_COST_EXTENDED_OFF`, `LIQUIDITY_COST_NOT_TIER_A` or `LIQUIDITY_COST_NOT_READ` when `costBps` is null. */
  reason: z.string().nullable(),
});
export type LiquidityCostRow = z.infer<typeof liquidityCostRowSchema>;

/** L3: the order cost of the rows of the scope. */
export const liquidityCostSchema = z.object({
  sizesUsd: z.tuple([z.literal(10_000), z.literal(100_000), z.literal(1_000_000)]),
  /** Whether the paid read of the tier A markets beyond the Overview's eight is on: off, only those eight have a cost. */
  extended: z.boolean(),
  /** One entry per row of `rows`, same order. */
  rows: z.array(liquidityCostRowSchema),
});
export type LiquidityCost = z.infer<typeof liquidityCostSchema>;

/** The answer of `GET /perps/liquidity`. */
export const perpsLiquiditySchema = z.object({
  /** When the backend built this answer. */
  updatedAt: count,
  /** Id of the market snapshot the market list comes from. Null when there was none. */
  seq: count.nullable(),
  scope: liquidityScopeSchema,
  sort: liquiditySortSchema,
  rows: blockSchema(liquidityRowsSchema),
  groups: blockSchema(liquidityGroupsSchema),
  cost: blockSchema(liquidityCostSchema),
});
export type PerpsLiquidity = z.infer<typeof perpsLiquiditySchema>;

/* ---- One market's own row: `GET /perps/liquidity/market` ---- */

/**
 * L1 for one market: its row of the list (`scope=all`, the same figures and the same rank), with what the rank is
 * counted among. `ranked` is how many markets have the figure the sort ranks by, so a page can say "5 of 340".
 */
export const liquidityMarketRowSchema = z.object({
  sort: liquiditySortSchema,
  bandsBp: liquidityRowsSchema.shape.bandsBp,
  /** Markets of the list, and how many of them have a read: what the rank is counted among. */
  markets: count,
  withRead: count,
  ranked: count,
  row: liquidityRowSchema,
});
export type LiquidityMarketRow = z.infer<typeof liquidityMarketRowSchema>;

/** L3 for one market: its cost row of the list, and the sizes its figures are for. */
export const liquidityMarketCostSchema = z.object({
  sizesUsd: liquidityCostSchema.shape.sizesUsd,
  extended: z.boolean(),
  row: liquidityCostRowSchema,
});
export type LiquidityMarketCost = z.infer<typeof liquidityMarketCostSchema>;

/** The answer of `GET /perps/liquidity/market`: the market's depth, spread and cost now, from the copies the list is made of. */
export const perpsLiquidityMarketSchema = z.object({
  /** When the backend built this answer. */
  updatedAt: count,
  /** Id of the market snapshot the market list comes from. Null when there was none. */
  seq: count.nullable(),
  /** The market as the market list names it (`xyz:SP500`), whatever case the request used. */
  market: z.string(),
  sort: liquiditySortSchema,
  row: blockSchema(liquidityMarketRowSchema),
  cost: blockSchema(liquidityMarketCostSchema),
});
export type PerpsLiquidityMarket = z.infer<typeof perpsLiquidityMarketSchema>;

/* ---- The history of one market: `GET /perps/liquidity/history` ---- */

/** The windows of a history request, in hours. */
export const liquidityHistoryHoursSchema = z.union([z.literal(24), z.literal(168), z.literal(720)]);
export type LiquidityHistoryHours = z.infer<typeof liquidityHistoryHoursSchema>;

/**
 * One series, as parallel arrays of the same length (one entry per hour, oldest first, the last being the latest
 * closed UTC hour). An hour with no figure is `null`, never 0. A figure is the state of the market at the hour's
 * last stored sample (one near its start and one near its end are written, the later one wins); depth figures
 * taken from a bucket book are lower bounds, as in the live rows.
 */
export const liquiditySeriesSchema = z.object({
  times: z.array(count),
  midPx: z.array(nullableNumber),
  spreadBp: z.array(nullableNumber),
  bid10Usd: z.array(nullableNumber),
  ask10Usd: z.array(nullableNumber),
  bid50Usd: z.array(nullableNumber),
  ask50Usd: z.array(nullableNumber),
  bid100Usd: z.array(nullableNumber),
  ask100Usd: z.array(nullableNumber),
  /** Cost of a market order of $10 K, $100 K, $1 M in basis points; null for a market whose cost is not read (see the live `cost` block). */
  slip10kBp: z.array(nullableNumber),
  slip100kBp: z.array(nullableNumber),
  slip1mBp: z.array(nullableNumber),
  /** Missing hours AFTER the first hour that has a book sample. The hours before it are not gaps: nothing was stored yet (`coverage.firstHourMs`). */
  gaps: z.array(hourlyGapSchema),
  coverage: hourlyCoverageSchema,
});
export type LiquiditySeries = z.infer<typeof liquiditySeriesSchema>;

/** The answer of `GET /perps/liquidity/history`. */
export const perpsLiquidityHistorySchema = z.object({
  updatedAt: count,
  /** The market as the market list names it (`xyz:SOXL`), whatever case the request used. */
  market: z.string(),
  hours: liquidityHistoryHoursSchema,
  series: blockSchema(liquiditySeriesSchema),
});
export type PerpsLiquidityHistory = z.infer<typeof perpsLiquidityHistorySchema>;

/** What the history read keeps in Redis: the series and the moment it was read. The answer's status is worked out from its age when a request is served. */
export const liquiditySeriesCopySchema = z.object({
  computedAt: count,
  /** Last hour of the window, epoch ms. */
  toHourMs: count,
  series: liquiditySeriesSchema,
});
export type LiquiditySeriesCopy = z.infer<typeof liquiditySeriesCopySchema>;
