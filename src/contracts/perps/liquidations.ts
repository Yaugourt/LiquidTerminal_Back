import { z } from 'zod';
import { blockSchema } from './overview';

/**
 * What the Liquidations tab of the Perpetuals section reads, inside the
 * standard `{ success: true, data }` envelope: `GET /perps/liquidations`
 * (a period and a scope) and `GET /perps/liquidations/market` (one market).
 *
 * Units are those of `market-rows.ts`: dollars for money, fractions for
 * shares, epoch milliseconds for times. A figure that cannot be known is
 * `null`, never 0; a true zero (no event in the window) stays 0.
 *
 * An event is one wallet liquidated in one transaction, counted once by the
 * deduplication of `liquidationEvents` (`src/repositories/prisma/liquidation-events.sql.ts`).
 * A row dated in the future is never in a figure: `quality` counts what was left out.
 * An event with no side (`liq_dir` null: spot backstop liquidations) is in the
 * totals and in `noSide`, never in `long` or `short`.
 *
 * A market belongs to the HIP-3 scope when its id has a DEX prefix (`xyz:SOXL`),
 * to the native scope otherwise.
 */

/** The windows of the page, and what a period reads back. */
export const liquidationsPeriodSchema = z.enum(['1h', '24h', '7d', '30d']);
export type LiquidationsPeriod = z.infer<typeof liquidationsPeriodSchema>;

export const liquidationsScopeSchema = z.enum(['all', 'native', 'hip3']);
export type LiquidationsScope = z.infer<typeof liquidationsScopeSchema>;

/** The windows of one market (`/perps/liquidations/market`). */
export const liquidationsMarketWindowSchema = z.enum(['24h', '7d', '30d']);
export type LiquidationsMarketWindow = z.infer<typeof liquidationsMarketWindowSchema>;

const nullableNumber = z.number().nullable();
const count = z.number().int();

/** The long side or the short side of the events that have one. */
const sidedSchema = z.object({
  volumeUsd: z.number(),
  count,
  /** This side's part of the volume of both sides, a fraction. Null when both are 0. */
  share: nullableNumber,
  /** volume / count of this side. Null with no event on this side. */
  avgSizeUsd: nullableNumber,
});

/** L1: the headline of the window. */
export const liquidationTotalsSchema = z.object({
  events: count,
  volumeUsd: z.number(),
  /** volumeUsd / events, the events with no side included. Null with no event. */
  avgSizeUsd: nullableNumber,
  /** The largest single event. Null with no event. */
  largestUsd: nullableNumber,
  /** Markets with at least one event. */
  markets: count,
});
export type LiquidationTotals = z.infer<typeof liquidationTotalsSchema>;

/** L2: long and short, and the events that have neither, apart. */
export const liquidationSidesSchema = z.object({
  /** Longs liquidated: a forced sale. */
  long: sidedSchema,
  /** Shorts liquidated: a forced purchase. */
  short: sidedSchema,
  /** Events with no side, kept out of the two shares. */
  noSide: z.object({ volumeUsd: z.number(), count }),
});
export type LiquidationSides = z.infer<typeof liquidationSidesSchema>;

/** One market of the window. */
export const liquidationMarketRowSchema = z.object({
  /** The market's id as the liquidation table writes it: `BTC`, `xyz:SOXL`. */
  market: z.string(),
  /** The HIP-3 DEX; null for a native market. */
  dex: z.string().nullable(),
  events: count,
  volumeUsd: z.number(),
  longUsd: z.number(),
  shortUsd: z.number(),
  noSideUsd: z.number(),
  longCount: count,
  shortCount: count,
  noSideCount: count,
  largestUsd: z.number(),
  /** volumeUsd / the volume of the scope, a fraction. Null when the scope has none. */
  share: nullableNumber,
  /** volumeUsd / the market's open interest now, a fraction. Null without an open interest, or without a market snapshot. */
  liqToOi: nullableNumber,
});
export type LiquidationMarketRow = z.infer<typeof liquidationMarketRowSchema>;

/** L3: every market with at least one event, largest volume first. */
export const liquidationByMarketSchema = z.object({
  rows: z.array(liquidationMarketRowSchema),
});
export type LiquidationByMarket = z.infer<typeof liquidationByMarketSchema>;

/** One size class: `fromUsd` included, `toUsd` excluded (null for the open top class). */
export const liquidationClassRowSchema = z.object({
  fromUsd: z.number(),
  toUsd: nullableNumber,
  events: count,
  volumeUsd: z.number(),
  /** The largest event of the class. Null when the class is empty. */
  largestUsd: nullableNumber,
  /** The class's part of the events / of the volume. Null when the scope has none. */
  shareOfEvents: nullableNumber,
  shareOfVolume: nullableNumber,
});

/** L4: events by size over the whole window. */
export const liquidationClassesSchema = z.object({
  /** The thresholds between two classes, ascending: the classes are `[0, b0)`, `[b0, b1)` ... `[bn, ∞)`. */
  boundsUsd: z.array(z.number()),
  rows: z.array(liquidationClassRowSchema),
});
export type LiquidationClasses = z.infer<typeof liquidationClassesSchema>;

/** One of the largest events. */
export const liquidationTopRowSchema = z.object({
  timeMs: z.number().int(),
  market: z.string(),
  /** Null for an event with no side. */
  side: z.enum(['Long', 'Short']).nullable(),
  notionalUsd: z.number(),
  fillPx: nullableNumber,
  markPx: nullableNumber,
  method: z.string().nullable(),
  /** The wallet liquidated, a full address: the screen shortens it. */
  user: z.string(),
});
export type LiquidationTopRow = z.infer<typeof liquidationTopRowSchema>;

/** L5: the largest events of the window, largest first. */
export const liquidationTopSchema = z.object({
  limit: count,
  rows: z.array(liquidationTopRowSchema),
});
export type LiquidationTop = z.infer<typeof liquidationTopSchema>;

/** One calendar minute that liquidated at least the floor. */
export const liquidationCascadeRowSchema = z.object({
  /** Start of the UTC minute, epoch ms. */
  startMs: z.number().int(),
  endMs: z.number().int(),
  volumeUsd: z.number(),
  count,
  longUsd: z.number(),
  shortUsd: z.number(),
  /** The market that liquidated most in that minute. */
  topMarket: z.object({ market: z.string(), volumeUsd: z.number() }).nullable(),
});

/**
 * L6: the busiest calendar minutes of the window, largest first. They are not the
 * alerts' cascades (a sliding 60 s window in memory): a minute here is a fixed
 * bucket of the stored events, so the list survives a restart.
 */
export const liquidationCascadesSchema = z.object({
  /** A minute needs at least this much liquidated to be listed. */
  floorUsd: z.number(),
  limit: count,
  rows: z.array(liquidationCascadeRowSchema),
});
export type LiquidationCascades = z.infer<typeof liquidationCascadesSchema>;

/** One bucket of the timeline; empty buckets are kept with zeros. */
export const liquidationBucketSchema = z.object({
  /** Start of the bucket, epoch ms. */
  t: z.number().int(),
  longUsd: z.number(),
  shortUsd: z.number(),
  noSideUsd: z.number(),
  longCount: count,
  shortCount: count,
  noSideCount: count,
});
export type LiquidationBucket = z.infer<typeof liquidationBucketSchema>;

/**
 * L7: the timeline. Buckets are aligned on the step; the first one may start
 * before `fromMs` (it holds the events from `fromMs` only) and the last one is
 * still running at `toMs`.
 */
export const liquidationChartSchema = z.object({
  stepMinutes: count,
  fromMs: z.number().int(),
  toMs: z.number().int(),
  buckets: z.array(liquidationBucketSchema),
});
export type LiquidationChart = z.infer<typeof liquidationChartSchema>;

/** L8: what the figures leave out, and how fresh the table is. */
export const liquidationQualitySchema = z.object({
  /** Rows of the table dated after the moment the window ends: left out of every figure above, never repaired here. */
  futureRows: z.object({ count, volumeUsd: z.number() }),
  /** Time of the latest event the table holds (not in the future). Null for an empty table. */
  lastEventAt: z.number().int().nullable(),
  /** Seconds between `lastEventAt` and the end of the window. Null for an empty table. */
  ingestLagS: nullableNumber,
});
export type LiquidationQuality = z.infer<typeof liquidationQualitySchema>;

/** The answer of `GET /perps/liquidations`. */
export const perpsLiquidationsSchema = z.object({
  /** When the backend built this answer. */
  updatedAt: z.number().int(),
  period: liquidationsPeriodSchema,
  scope: liquidationsScopeSchema,
  /** The window the figures cover: from `fromMs` to the moment the copy was computed. */
  window: z.object({ fromMs: z.number().int(), toMs: z.number().int() }),
  totals: blockSchema(liquidationTotalsSchema),
  sides: blockSchema(liquidationSidesSchema),
  byMarket: blockSchema(liquidationByMarketSchema),
  classes: blockSchema(liquidationClassesSchema),
  top: blockSchema(liquidationTopSchema),
  cascades: blockSchema(liquidationCascadesSchema),
  chart: blockSchema(liquidationChartSchema),
  quality: blockSchema(liquidationQualitySchema),
});
export type PerpsLiquidations = z.infer<typeof perpsLiquidationsSchema>;

/** The answer of `GET /perps/liquidations/market`: one market, one window. */
export const perpsMarketLiquidationsSchema = z.object({
  updatedAt: z.number().int(),
  /** The market's id as asked, in the spelling of the market list. */
  market: z.string(),
  window: liquidationsMarketWindowSchema,
  /** Time of the latest liquidation recorded on any market, epoch ms, when the figures were computed. Null for an empty table. */
  lastEventAt: z.number().int().nullable(),
  totals: blockSchema(liquidationTotalsSchema),
  sides: blockSchema(liquidationSidesSchema),
  top: blockSchema(liquidationTopSchema),
  chart: blockSchema(liquidationChartSchema),
});
export type PerpsMarketLiquidations = z.infer<typeof perpsMarketLiquidationsSchema>;

/* ---- What a view keeps: the rows of the database read once per period (internal, stored by the scheduler) ---- */

/** The events of one market in the window, as the database sums them. */
export const coinAggregateSchema = z.object({
  coin: z.string(),
  events: count,
  volumeUsd: z.number(),
  largestUsd: z.number(),
  longCount: count,
  longUsd: z.number(),
  shortCount: count,
  shortUsd: z.number(),
  noSideCount: count,
  noSideUsd: z.number(),
});
export type CoinAggregate = z.infer<typeof coinAggregateSchema>;

/** The events of one size class (one HIP-3 side of the table). */
export const classAggregateSchema = z.object({
  hip3: z.boolean(),
  /** Index of the class: 0 is under the first bound. */
  index: count,
  events: count,
  volumeUsd: z.number(),
  largestUsd: z.number(),
});
export type ClassAggregate = z.infer<typeof classAggregateSchema>;

/** The events of one timeline bucket (one HIP-3 side of the table). */
export const bucketAggregateSchema = liquidationBucketSchema.extend({ hip3: z.boolean() });
export type BucketAggregate = z.infer<typeof bucketAggregateSchema>;

export const minuteAggregateSchema = z.object({
  startMs: z.number().int(),
  volumeUsd: z.number(),
  count,
  longUsd: z.number(),
  shortUsd: z.number(),
  topMarket: z.string().nullable(),
  topMarketUsd: nullableNumber,
});
export type MinuteAggregate = z.infer<typeof minuteAggregateSchema>;

/** A scope's list, one per scope. */
const perScope = <T extends z.ZodType>(item: T) => z.object({ all: z.array(item), native: z.array(item), hip3: z.array(item) });

/** One period as the scheduler keeps it: everything the twelve answers of that period are made of. */
export const liquidationsViewSchema = z.object({
  period: liquidationsPeriodSchema,
  /** Start of the window, and the moment it ends (the clock of the statement). */
  fromMs: z.number().int(),
  toMs: z.number().int(),
  stepMinutes: count,
  coins: z.array(coinAggregateSchema),
  /** Open interest in dollars from the market snapshot, for each market of `coins` (null when it has none). Null itself when there was no snapshot to read. */
  oiUsd: z.record(z.string(), nullableNumber).nullable(),
  /** When the snapshot's figures were read upstream; null when `oiUsd` is. */
  oiReadAt: z.number().int().nullable(),
  classes: z.array(classAggregateSchema),
  buckets: z.array(bucketAggregateSchema),
  top: perScope(liquidationTopRowSchema),
  cascades: perScope(minuteAggregateSchema),
  quality: liquidationQualitySchema,
});
export type LiquidationsView = z.infer<typeof liquidationsViewSchema>;

/** One market and one window as the cache keeps them (internal). */
export const marketLiquidationsViewSchema = z.object({
  market: z.string(),
  window: liquidationsMarketWindowSchema,
  /** When the figures were computed: the end of the window. */
  computedAt: z.number().int(),
  fromMs: z.number().int(),
  stepMinutes: count,
  /** The latest event of the whole table at that moment, not of this market. */
  lastEventAt: z.number().int().nullable(),
  /** Null when the market had no event in the window. */
  coin: coinAggregateSchema.nullable(),
  buckets: z.array(liquidationBucketSchema),
  top: z.array(liquidationTopRowSchema),
});
export type MarketLiquidationsView = z.infer<typeof marketLiquidationsViewSchema>;
