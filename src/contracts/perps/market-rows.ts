import { z } from 'zod';

/**
 * Contract of the Perpetuals market rows and of the figures computed from them
 * (`src/services/perps/perps.rows.ts`). The Zod schemas are the source of
 * truth: the types are inferred from them, the front checks its own copy of
 * the types against a recorded answer.
 *
 * Units, the same everywhere:
 * - prices and dollar amounts: plain numbers, no rounding;
 * - `chg24h`, `chg7d`, `premium`, every share and every `fundingRate`: fractions (0.01 is 1 %);
 * - `fundingYr` and `capUsedPct`: percent (10.95 is 10.95 %), as the screens print them;
 * - absence is `null`, never 0. A true zero stays 0.
 */

const nullableNumber = z.number().nullable();

/** One tradable market, native or HIP-3. */
export const marketRowSchema = z.object({
  /** The market's id as Hyperliquid names it: `BTC`, `xyz:SOXL`. */
  id: z.string(),
  /** The id without the DEX prefix: `SOXL`. */
  name: z.string(),
  /** The HIP-3 DEX; null for a native market. */
  dex: z.string().nullable(),
  /**
   * Lower-case category key. Natives are `crypto`. A HIP-3 market has the one
   * Hyperliquid lists it under (`FX` and `fx` are one key), `other` when the
   * list has no entry for it, and null while there is no category copy at all.
   */
  category: z.string().nullable(),
  markPx: nullableNumber,
  prevDayPx: nullableNumber,
  /** mark / prevDayPx - 1. */
  chg24h: nullableNumber,
  /** mark / open of the first hourly candle 7 days back - 1. From the hourly price line (`/perps/series`); null for a market with no line or a line under 6 days. */
  chg7d: nullableNumber,
  /** 24 h volume in dollars, this market only. */
  volume24hUsd: nullableNumber,
  /** Open interest in dollars: base units x mark. */
  oiUsd: nullableNumber,
  /** Hourly funding rate. */
  fundingRate: nullableNumber,
  /** Hourly rate x 8,760, in percent. */
  fundingYr: nullableNumber,
  /** Hyperliquid's premium of mark over oracle. */
  premium: nullableNumber,
  oraclePx: nullableNumber,
  midPx: nullableNumber,
  /** Prices of Hyperliquid's impact notional: [bid side, ask side]. */
  impactPxs: z.tuple([z.number(), z.number()]).nullable(),
  /** 24 h volume in the market's own unit. */
  dayBaseVlm: nullableNumber,
  maxLeverage: nullableNumber,
  onlyIsolated: z.boolean().nullable(),
  /** Open interest cap in dollars (`assetToStreamingOiCap`). Null for a native market (Hyperliquid publishes none in dollars), for a market the cap list does not name, and without a caps copy. */
  capUsd: nullableNumber,
  /** oiUsd / capUsd, in percent, from the open interest of the same snapshot. Null when either is. */
  capUsedPct: nullableNumber,
  /** Listed by Hyperliquid as at its open interest cap. Null when the list of the market's DEX was not read: not known, which is not false. */
  atCap: z.boolean().nullable(),
  /** True when no live frame was available and the row was built from the data API's last tour. */
  stale: z.boolean(),
});
export type MarketRow = z.infer<typeof marketRowSchema>;

/**
 * Weighted average, weighted median and the leave-one-out test of the headline
 * rule (DS-DONNEES 7.1). Every figure is null when no sample has a weight.
 */
export const weightedStatsSchema = z.object({
  /** Samples that entered the figures. */
  n: z.number().int(),
  avg: nullableNumber,
  med: nullableNumber,
  /** True when removing one market flips the sign of the average or moves it by more than half its value. */
  flip: z.boolean(),
  /** The market whose removal moves the average most, and the average without it. Reported whether or not it flips. */
  influencer: z.object({ id: z.string(), without: z.number() }).nullable(),
  /** What the screen leads with: the median when `flip`, the average otherwise. */
  head: nullableNumber,
  headKind: z.enum(['avg', 'med']).nullable(),
});
export type WeightedStats = z.infer<typeof weightedStatsSchema>;

export const groupStatsSchema = z.object({
  /** Markets of the group that entered the figures. */
  markets: z.number().int(),
  stats: weightedStatsSchema,
});
export type GroupStats = z.infer<typeof groupStatsSchema>;

const splitNumberSchema = z.object({ total: nullableNumber, native: nullableNumber, hip3: nullableNumber });
const sharesSchema = z.object({ native: nullableNumber, hip3: nullableNumber });

export const dexSummarySchema = z.object({
  /** The DEX's name, `native` for the main one. */
  dex: z.string(),
  volumeUsd: nullableNumber,
  oiUsd: nullableNumber,
  markets: z.number().int(),
  /** Share of the HIP-3 volume; null for the native entry and when HIP-3 has no volume. */
  volumeShare: nullableNumber,
  oiShare: nullableNumber,
  /** Full name from `perpDexs` (`XYZ`, `Markets by Kinetiq`); `Hyperliquid` for the main DEX; null when the caps copy is missing or does not list the DEX. */
  fullName: z.string().nullable(),
  /** Tradable markets of this DEX at their open interest cap; null when the DEX's at-cap list was not read. */
  atCap: z.array(z.string()).nullable(),
});
export type DexSummary = z.infer<typeof dexSummarySchema>;

const rankedListSchema = z.object({
  rows: z.array(marketRowSchema),
  /** The listed markets' part of the whole figure (all markets that have it). */
  share: nullableNumber,
  /** How many of the listed markets are HIP-3. */
  hip3Count: z.number().int(),
});
export type RankedList = z.infer<typeof rankedListSchema>;

/** Tradable markets at their open interest cap, over every DEX whose list was read. */
export const atCapSummarySchema = z.object({
  count: z.number().int(),
  /** Market ids, largest open interest first. */
  markets: z.array(z.string()),
  /** False when a tradable market belongs to a DEX whose list was not read: the count is then a lower bound. */
  complete: z.boolean(),
});
export type AtCapSummary = z.infer<typeof atCapSummarySchema>;

/** One category (O5). */
export const categorySummarySchema = z.object({
  /** Lower-case key: `crypto`, `stocks`, `indices`, ... and `other` for HIP-3 markets with no category. */
  key: z.string(),
  markets: z.number().int(),
  /** Sum of the markets' own 24 h volumes; null when none of them has one. */
  volumeUsd: nullableNumber,
  /** Native part of it; null without the native source. A category with no native market has 0. */
  nativeVolumeUsd: nullableNumber,
  /** HIP-3 part of it; null without the HIP-3 source. */
  hip3VolumeUsd: nullableNumber,
  oiUsd: nullableNumber,
  /** This category's part of the volume of every category, a fraction. Null without both sources: a share of the natives alone would be made up. */
  volumeShare: nullableNumber,
  /** 24 h change weighted by volume, over the markets at or above the volume floor; null when none is. A fraction. */
  move: nullableNumber,
  /** How many markets `move` is made of. */
  moveMarkets: z.number().int(),
});
export type CategorySummary = z.infer<typeof categorySummarySchema>;

export const perpsRowsSchema = z.object({
  /** Which inputs were present. Without HIP-3 the figures cover the natives only and `complete` is false. */
  sources: z.object({ native: z.boolean(), hip3: z.boolean() }),
  complete: z.boolean(),
  /** Every tradable market, natives first in universe order, then HIP-3 in universe order. */
  rows: z.array(marketRowSchema),
  totals: z.object({
    volumeUsd: splitNumberSchema,
    oiUsd: splitNumberSchema,
    /** Tradable markets. */
    markets: z.object({ total: z.number().int().nullable(), native: z.number().int().nullable(), hip3: z.number().int().nullable() }),
    /** Markets left out of a sum because the figure is missing. */
    skipped: z.object({ volume: z.number().int(), oi: z.number().int() }),
  }),
  /** Native / HIP-3 parts of the whole, as fractions. All null without HIP-3: a native-only share of 100 % would be made up. */
  shares: z.object({ volume: sharesSchema, oi: sharesSchema, markets: sharesSchema }),
  /** Native first, then the HIP-3 DEX that have a tradable market, largest volume first. */
  byDex: z.array(dexSummarySchema),
  /** Tradable markets at their open interest cap; null without a caps copy. */
  atCap: atCapSummarySchema.nullable(),
  /**
   * One entry per category, largest volume first; null without a categories
   * copy (the HIP-3 markets cannot be placed). `unclassified` is how many
   * HIP-3 markets the copy has no entry for: they are in `other`.
   */
  categories: z.object({ list: z.array(categorySummarySchema), unclassified: z.number().int() }).nullable(),
  /** DEX with no tradable market; null without HIP-3. */
  haltedDexes: z.array(z.string()).nullable(),
  /** Halted markets of the halted DEX; null without HIP-3. */
  haltedMarkets: z.number().int().nullable(),
  moves: z.object({
    /** Markets need this much 24 h volume (dollars) to enter. */
    floorUsd: z.number(),
    /** Markets with no volume or no 24 h change: out of the figures, counted here. */
    skipped: z.number().int(),
    up: z.number().int(),
    down: z.number().int(),
    flat: z.number().int(),
    /** 24 h change weighted by volume. */
    all: groupStatsSchema,
    native: groupStatsSchema,
    hip3: groupStatsSchema,
    gainers: z.array(marketRowSchema),
    losers: z.array(marketRowSchema),
  }),
  funding: z.object({
    /** The lists need this much open interest (dollars). */
    floorUsd: z.number(),
    /** Markets with no funding or no open interest: out of the figures, counted here. */
    skipped: z.number().int(),
    /** Funding above zero: longs pay shorts. */
    longsPay: z.number().int(),
    shortsPay: z.number().int(),
    atZero: z.number().int(),
    /** Annual funding in percent, weighted by open interest in dollars. */
    all: groupStatsSchema,
    native: groupStatsSchema,
    hip3: groupStatsSchema,
    /** Markets at or above the floor, which the lists draw from. */
    eligible: z.number().int(),
    highest: z.array(marketRowSchema),
    lowest: z.array(marketRowSchema),
  }),
  largest: z.object({ byVolume: rankedListSchema, byOi: rankedListSchema }),
});
export type PerpsRows = z.infer<typeof perpsRowsSchema>;
