import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { tradersLiquidatedSchema } from './overview';

/**
 * What `GET /traders/exposure` answers inside `{ success: true, data }`: the open positions of the wallets of the
 * positioning cohort (the first 50 by 24 h volume, then the best 24 h results, up to 80), native perpetual markets only
 * (Hyperliquid's `clearinghouseState` carries no HIP-3 market). "Top traders, not the market": no figure here is the
 * market's, and none is a signal. Dollars are USD, shares and distances fractions, times epoch ms, absence `null`
 * and never 0. A missing liquidation price is `null`, never 0.
 */

const int = z.number().int();
const nullableNumber = z.number().nullable();
const side = z.enum(['long', 'short']);

/* ---- The copy the loop keeps (parsed when read) ---- */

/** One open position exactly as Hyperliquid gives it (numbers parsed, nothing derived). */
export const positionCopySchema = z.object({
  coin: z.string(),
  side,
  /** Absolute size in coin units. */
  size: z.number(),
  /** Absolute value of the position, dollars. */
  value: z.number(),
  entryPx: nullableNumber,
  leverage: z.object({ type: z.enum(['cross', 'isolated']), value: z.number() }),
  unrealizedPnl: nullableNumber,
  /** Null when Hyperliquid gives none. */
  liquidationPx: nullableNumber,
  marginUsed: nullableNumber,
});
export type PositionCopy = z.infer<typeof positionCopySchema>;

export const positionsCopySchema = z.object({
  /** Epoch ms of the tick. */
  readAt: int,
  cohortSize: int,
  rows: z.array(z.object({ address: z.string(), readAt: int, positions: z.array(positionCopySchema) })),
});
export type PositionsCopy = z.infer<typeof positionsCopySchema>;

/* ---- The answer ---- */

export const exposureGlanceSchema = z.object({
  /** Wallets picked, wallets whose state was read, and of them those with an open position. */
  cohortSize: int,
  addressesRead: int,
  withPosition: int,
  longPositions: int,
  shortPositions: int,
  longValue: z.number(),
  shortValue: z.number(),
  largest: z.object({ coin: z.string(), side, value: z.number() }).nullable(),
});
export type ExposureGlance = z.infer<typeof exposureGlanceSchema>;

const bucketSchema = z.object({ value: z.number(), positions: int });

export const exposureLeverageSchema = z.object({
  /** Median of the positions' leverage, and the median weighted by value; null with no position. */
  median: nullableNumber,
  weightedMedian: nullableNumber,
  buckets: z.array(bucketSchema.extend({ key: z.string(), min: z.number(), max: nullableNumber })),
});
export type ExposureLeverage = z.infer<typeof exposureLeverageSchema>;

export const exposureMarginSchema = z.object({ cross: bucketSchema, isolated: bucketSchema });
export type ExposureMargin = z.infer<typeof exposureMarginSchema>;

export const exposureDistanceSchema = z.object({
  /** Positions with a liquidation price and a distance up to 100 %. */
  counted: int,
  buckets: z.array(bucketSchema.extend({ key: z.string(), min: z.number(), max: z.number() })),
  /** Positions Hyperliquid gives no liquidation price for. */
  noPrice: int,
  /** Positions whose distance is above 100 %: indicative only for cross margin, left out of the buckets. */
  above: int,
  /** Positions whose price is already past the mark (the state was read between two marks). */
  pastMark: int,
});
export type ExposureDistance = z.infer<typeof exposureDistanceSchema>;

export const exposureWalletSchema = z.object({
  address: z.string(),
  readAt: int,
  vault: z.boolean().nullable(),
  name: z.string().nullable(),
});

export const exposurePositionRowSchema = z.object({
  /** Index into `wallets`. */
  wallet: int,
  coin: z.string(),
  side,
  size: z.number(),
  value: z.number(),
  leverage: z.number(),
  margin: z.enum(['cross', 'isolated']),
  entryPx: nullableNumber,
  unrealizedPnl: nullableNumber,
  liquidationPx: nullableNumber,
  /** Mark price taken from the same state: value over size. */
  markPx: z.number(),
  /** Distance from the mark to the liquidation price on the losing side, a fraction of the mark; null without a price; negative when the price is already past the mark. Indicative above 100 % and for cross margin. */
  distance: nullableNumber,
  marginUsed: nullableNumber,
});
export type ExposurePositionRow = z.infer<typeof exposurePositionRowSchema>;

export const exposurePositionsSchema = z.object({
  wallets: z.array(exposureWalletSchema),
  /** Every open position, largest value first. */
  rows: z.array(exposurePositionRowSchema),
});
export type ExposurePositions = z.infer<typeof exposurePositionsSchema>;

export const exposureMarketRowSchema = z.object({
  coin: z.string(),
  value: z.number(),
  longValue: z.number(),
  shortValue: z.number(),
  longShare: nullableNumber,
  longs: int,
  shorts: int,
  /** The largest position's part of the market's value read. */
  largestShare: nullableNumber,
  wallets: int,
});

export const exposureMarketsSchema = z.object({
  markets: int,
  /** The ten largest markets' part of the value read; null when there are ten or fewer. */
  topTenShare: nullableNumber,
  largest: z.object({ coin: z.string(), value: z.number() }).nullable(),
  /** Markets held by a single address. */
  singleAddress: int,
  rows: z.array(exposureMarketRowSchema),
});
export type ExposureMarkets = z.infer<typeof exposureMarketsSchema>;

/**
 * What the read positions pay or receive in funding, dollars an HOUR, if the current rate held: value x hourly rate. Above 0
 * is received, under 0 is paid. Not the funding paid: the rate changes every hour.
 */
export const exposureFundingSchema = z.object({
  /** Dollars an hour received by the positions on the paid side, and paid by the others (negative); `net` is their sum. */
  received: z.number(),
  paid: z.number(),
  net: z.number(),
  /** Value of the positions counted, dollars. */
  value: z.number(),
  /** Positions of a market whose rate is not in the snapshot: not counted. */
  noRate: int,
  /** Wallets by the sum of their positions. */
  walletsReceiving: int,
  walletsPaying: int,
  /** The markets held, most dollars moved first. Their value by side is in `markets`. */
  rows: z.array(
    z.object({
      coin: z.string(),
      /** Hourly rate, a fraction; above 0 longs pay shorts. */
      rate: z.number(),
      received: z.number(),
      paid: z.number(),
      net: z.number(),
    })
  ),
});
export type ExposureFunding = z.infer<typeof exposureFundingSchema>;

export const tradersExposureSchema = z.object({
  glance: blockSchema(exposureGlanceSchema),
  leverage: blockSchema(exposureLeverageSchema),
  margin: blockSchema(exposureMarginSchema),
  distance: blockSchema(exposureDistanceSchema),
  positions: blockSchema(exposurePositionsSchema),
  markets: blockSchema(exposureMarketsSchema),
  funding: blockSchema(exposureFundingSchema),
  /** Our liquidation table over the last 24 h (same figures as the Overview's). */
  liquidated: blockSchema(tradersLiquidatedSchema),
});
export type TradersExposure = z.infer<typeof tradersExposureSchema>;
