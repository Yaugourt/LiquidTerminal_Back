import { z } from 'zod';
import { atCapSummarySchema, categorySummarySchema, dexSummarySchema, marketRowSchema, weightedStatsSchema } from './market-rows';
import { revenueBlockSchema } from './revenue';
import { perpsReasonsSchema, perpsSourceSchema, perpsStatusSchema, type PerpsSource, type PerpsStatus } from './status';

/**
 * What `GET /perps/overview` answers inside the standard `{ success: true, data }`
 * envelope: the figures of the Perpetuals Overview, one block per panel.
 *
 * Units are those of `market-rows.ts`: fractions for changes, shares and
 * funding rates, percent for annual funding, dollars for money, epoch
 * milliseconds for times. A figure that cannot be known is `null`, never 0.
 *
 * Every block is `{ status, readAt, source, reasons, data }`:
 * - `readAt` is when the oldest input of the block was read upstream (the
 *   screens print "read hh:mm" from it), never when the answer was built;
 * - `data` is null only when `status` is `unavailable`;
 * - `reasons` are machine codes that say why a block is not `ok`.
 */

/** The code of a block whose data does not exist yet: a later change fills it. */
export const BLOCK_NOT_BUILT_YET = 'NOT_BUILT_YET';

export function blockSchema<T extends z.ZodType>(data: T) {
  return z
    .object({
      status: perpsStatusSchema,
      readAt: z.number().int().nullable(),
      source: z.array(perpsSourceSchema),
      reasons: perpsReasonsSchema,
      data: data.nullable(),
    })
    .refine(dataIsNullExactlyWhenUnavailable, { message: 'data is null exactly when the block is unavailable' });
}

function dataIsNullExactlyWhenUnavailable(block: unknown): boolean {
  const { status, data } = block as { status: PerpsStatus; data: unknown };
  return (status === 'unavailable') === (data === null);
}
export type Block<T> = {
  status: PerpsStatus;
  readAt: number | null;
  source: PerpsSource[];
  reasons: string[];
  data: T | null;
};

/** A block no change has built yet: always `unavailable`, with this one reason, so the contract is the same from now. */
export const notBuiltBlockSchema = z.object({
  status: z.literal('unavailable'),
  readAt: z.null(),
  source: z.tuple([]),
  reasons: z.tuple([z.literal(BLOCK_NOT_BUILT_YET)]),
  data: z.null(),
});
export type NotBuiltBlock = z.infer<typeof notBuiltBlockSchema>;

const nullableNumber = z.number().nullable();
const nullableCount = z.number().int().nullable();

/** One native / HIP-3 split of a figure. Every part is null when a source has no copy. */
const ribbonFigureSchema = z.object({
  total: nullableNumber,
  native: nullableNumber,
  hip3: nullableNumber,
  /** Native and HIP-3 parts of the total, as fractions. Null without both sources: a native-only share of 100 % would be made up. */
  shares: z.object({ native: nullableNumber, hip3: nullableNumber }),
  /**
   * Change since 24 h ago, a fraction: this total over the total of the same
   * perimeter (native and HIP-3 markets) sampled 24 h before, from our own
   * hourly series. Null for the first 24 hours of the series, when the total is
   * null, and when no sample was read within 90 minutes of 24 h ago.
   */
  vsYesterday: nullableNumber,
  /** When the sample `vsYesterday` compares with was read, epoch ms. Null exactly when `vsYesterday` is. */
  vsYesterdayAt: z.number().int().nullable(),
});

/** One side of the liquidations of the last 24 hours. */
export const liquidationSideSchema = z.object({
  volumeUsd: z.number(),
  count: z.number().int(),
  /** This side's part of the volume of both sides, a fraction. Null when both are 0. */
  share: nullableNumber,
});
export type LiquidationSide = z.infer<typeof liquidationSideSchema>;

/** O1: the ribbon. */
export const ribbonSchema = z.object({
  /** Sum of the markets' own 24 h volumes. */
  volumeUsd: ribbonFigureSchema,
  /** Sum of the markets' open interest in dollars. */
  oiUsd: ribbonFigureSchema,
  /** Tradable markets. */
  markets: z.object({
    total: nullableCount,
    native: nullableCount,
    hip3: nullableCount,
    shares: z.object({ native: nullableNumber, hip3: nullableNumber }),
  }),
  /** Markets left out of a sum because their figure is missing. */
  skipped: z.object({ volume: z.number().int(), oi: z.number().int() }),
  /** Long and short liquidations of the last 24 hours, from our database. Null when it cannot be read. */
  liquidations: z.object({ long: liquidationSideSchema, short: liquidationSideSchema }).nullable(),
  /** TWAP counts. Always null until the TWAP change defines them. */
  twap: z.null(),
});
export type Ribbon = z.infer<typeof ribbonSchema>;

const groupStatsSchema = z.object({ markets: z.number().int(), stats: weightedStatsSchema });

/** O2: price moves over 24 hours. */
export const movesSchema = z.object({
  /** A market needs this much 24 h volume (dollars) to enter. */
  floorUsd: z.number(),
  /** Markets with no volume or no 24 h change, out of the figures. */
  skipped: z.number().int(),
  up: z.number().int(),
  down: z.number().int(),
  flat: z.number().int(),
  /** 24 h change weighted by volume. Without a HIP-3 copy `all` covers the natives and `hip3` is null. */
  all: groupStatsSchema,
  native: groupStatsSchema.nullable(),
  hip3: groupStatsSchema.nullable(),
  gainers: z.array(marketRowSchema),
  losers: z.array(marketRowSchema),
});
export type Moves = z.infer<typeof movesSchema>;

/** O3: funding. */
export const fundingBlockSchema = z.object({
  /** The highest and lowest lists need this much open interest (dollars). */
  floorUsd: z.number(),
  /** Markets with no funding or no open interest, out of the figures. */
  skipped: z.number().int(),
  /** Funding above zero: longs pay shorts. */
  longsPay: z.number().int(),
  shortsPay: z.number().int(),
  atZero: z.number().int(),
  /** Annual funding in percent, weighted by open interest in dollars. */
  all: groupStatsSchema,
  native: groupStatsSchema.nullable(),
  hip3: groupStatsSchema.nullable(),
  /** Markets at or above the floor, which the two lists draw from. */
  eligible: z.number().int(),
  highest: z.array(marketRowSchema),
  lowest: z.array(marketRowSchema),
  /** The next full UTC hour after the answer was built: funding is paid every hour. */
  nextPaymentAt: z.number().int(),
});
export type FundingBlock = z.infer<typeof fundingBlockSchema>;

const rankedListSchema = z.object({
  rows: z.array(marketRowSchema),
  /** The listed markets' part of the whole figure. */
  share: nullableNumber,
  /** How many of the listed markets are HIP-3. */
  hip3Count: z.number().int(),
});

/** O4: the largest markets, by volume and by open interest. The 7 d change comes from the hourly price lines (null for a market that has none); the cap fields come from the caps copy (null for a native market's `capUsd` and `capUsedPct`, and on every row without a copy). */
export const largestSchema = z.object({
  byVolume: rankedListSchema,
  byOi: rankedListSchema,
});
export type Largest = z.infer<typeof largestSchema>;

/** O5: by category. */
export const categoriesBlockSchema = z.object({
  /** A market needs this much 24 h volume (dollars) to enter a category's `move`. */
  floorUsd: z.number(),
  /** Largest volume first. Natives are `crypto`; a HIP-3 market with no category is in `other`. */
  list: z.array(categorySummarySchema),
  /** HIP-3 markets Hyperliquid lists no category for: they are in `other`, counted here so the bucket is not mistaken for a category Hyperliquid names. */
  unclassified: z.number().int(),
  /** Sum of the categories' volumes; null when none has one. */
  totalVolumeUsd: nullableNumber,
  /** Everything but `crypto`: the volume, its share of the total and the largest of those categories. Shares are null without both sources. */
  outsideCrypto: z.object({
    volumeUsd: nullableNumber,
    share: nullableNumber,
    largest: z.object({ key: z.string(), volumeUsd: z.number() }).nullable(),
  }),
});
export type CategoriesBlock = z.infer<typeof categoriesBlockSchema>;

const dexTotalSchema = z.object({ volumeUsd: nullableNumber, oiUsd: nullableNumber, markets: nullableCount });

/** O6: by DEX. */
export const dexBlockSchema = z.object({
  /** Native first, then the HIP-3 DEX that have a tradable market, largest volume first. */
  byDex: z.array(dexSummarySchema),
  /** All HIP-3 DEX together; the parts are null without a HIP-3 copy. */
  hip3: dexTotalSchema,
  /** Native and HIP-3 together; null without both sources. */
  all: dexTotalSchema,
  /** HIP-3 DEX with at least one tradable market; null without a HIP-3 copy. */
  activeDexes: nullableCount,
  /** HIP-3 DEX with no tradable market; null without a HIP-3 copy. */
  haltedDexes: z.array(z.string()).nullable(),
  /** Halted markets of those DEX; null without a HIP-3 copy. */
  haltedMarkets: nullableCount,
  /** Tradable markets at their open interest cap, every DEX together; null without a caps copy. Each DEX's own list is in `byDex`. */
  atCap: atCapSummarySchema.nullable(),
});
export type DexBlock = z.infer<typeof dexBlockSchema>;

/** One bucket of the 24 h liquidation histogram. */
export const liquidationBucketSchema = z.object({
  /** Start of the bucket, epoch ms. */
  t: z.number().int(),
  longUsd: z.number(),
  shortUsd: z.number(),
  longCount: z.number().int(),
  shortCount: z.number().int(),
});

/** O8: liquidations over the last 24 hours, from our database. */
export const liquidationsSchema = z.object({
  windowHours: z.literal(24),
  long: liquidationSideSchema,
  short: liquidationSideSchema,
  /** (long + short volume) / (long + short count). Events with no side are out of it. Null when there is none. */
  avgSizeUsd: nullableNumber,
  /** The largest single liquidation. Null when there is none. */
  maxUsd: nullableNumber,
  /** The coin with the most liquidated volume. Null when there is none. */
  topCoin: z.object({ coin: z.string(), volumeUsd: z.number() }).nullable(),
  /** Events the database holds with no side: in neither long nor short, nor in the average. */
  unsided: z.object({ count: z.number().int(), volumeUsd: z.number() }),
  bucketMinutes: z.number().int(),
  /** The 24 h histogram, oldest first, empty buckets kept with zeros. Null when it cannot be read. */
  buckets: z.array(liquidationBucketSchema).nullable(),
});
export type Liquidations = z.infer<typeof liquidationsSchema>;

/** The answer of `GET /perps/overview`. */
export const perpsOverviewSchema = z.object({
  /** When the backend built this answer. */
  updatedAt: z.number().int(),
  /**
   * Id of the market snapshot the market blocks come from: the same as the `seq`
   * of `GET /perps/markets` built from it. Null only when no market copy exists
   * and just the liquidations could be served.
   */
  seq: z.number().int().nullable(),
  ribbon: blockSchema(ribbonSchema),
  moves: blockSchema(movesSchema),
  funding: blockSchema(fundingBlockSchema),
  largest: blockSchema(largestSchema),
  categories: blockSchema(categoriesBlockSchema),
  dexes: blockSchema(dexBlockSchema),
  /** Not built yet. */
  orderCost: notBuiltBlockSchema,
  liquidations: blockSchema(liquidationsSchema),
  /** Not built yet. */
  twapFlow: notBuiltBlockSchema,
  /** O10: protocol fees, a rolling figure and 30 daily points, from our own samples. */
  revenue: blockSchema(revenueBlockSchema),
});
export type PerpsOverview = z.infer<typeof perpsOverviewSchema>;
