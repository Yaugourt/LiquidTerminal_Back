import { z } from 'zod';
import { tradeSideSchema } from '../perps/order-flow';
import { blockSchema } from '../perps/overview';
import { twapStatusGroupSchema } from '../perps/twap';
import { spotVolumeReasonSchema } from './markets';
import { spotPairRefSchema } from './overview';

/**
 * What `GET /spot/order-flow` answers inside the standard `{ success: true, data }` envelope: the figures of the Spot
 * Order flow tab, one block per panel. The envelope of a block, the model and the pair names are those of
 * `overview.ts`.
 *
 * Two inputs: the TWAP orders, from the shared view of the data provider's TWAP list, and the trades, from the live
 * fills. Only listed spot pairs are counted.
 *
 * Units: sizes (`sz`) are in the pair's BASE token; prices (`px`) in its QUOTE token; every `...Usd` figure and
 * `volume24h` are US dollars (a quote token is worth its price against USDC, never assumed $1); `priceUsd` is the mid of
 * the pair's book in dollars; `ofVolume` is a ratio of dollars to dollars (0.5 is half of a day's volume, it can pass 1);
 * lengths are minutes; times are epoch milliseconds. A figure that cannot be known is `null` with its reason, never 0;
 * a true zero stays 0. Buying and selling are two figures side by side and are never netted.
 *
 * WHAT IS LEFT TO EXECUTE IS AN ESTIMATE. The source reports no executed amount for a running order, and a TWAP slices
 * evenly over its length: of an order of `sz` started at `startedAt` and ending at `endsAt`, the share left at instant
 * `t` is `(endsAt - t) / (endsAt - startedAt)`, held between 0 and 1. `leftSz` is `sz` times that share and `leftUsd`
 * is `leftSz * priceUsd`, both at `estimatedAt`. A page runs them down by recomputing them with its own `t`; an order
 * whose `endsAt` has passed has nothing left and leaves the list. A randomized or slowed order can be ahead of or behind
 * that line.
 */

const time = z.number().int();
const count = z.number().int().min(0);
const nullableNumber = z.number().nullable();
const ratio = z.number().min(0).nullable();

/** Why a pair has no price in dollars: the venue's reading says nothing of it; its book has no mid; its quote has no price against USDC. */
export const spotPriceUsdReasonSchema = z.enum(['no_context', 'no_mid', 'unpriced_quote']);
export type SpotPriceUsdReason = z.infer<typeof spotPriceUsdReasonSchema>;

/** Why an order, or the orders of a pair, have no ratio to the volume: they have no dollar value; the volume is missing; nothing traded in 24 hours. */
export const spotOfVolumeReasonSchema = z.enum(['no_price', ...spotVolumeReasonSchema.options, 'no_trade']);
export type SpotOfVolumeReason = z.infer<typeof spotOfVolumeReasonSchema>;

/** Dollars bought and sold: `total` is the two added, never one less the other. */
export const spotTwoSidesSchema = z.object({ buy: z.number(), sell: z.number(), total: z.number() });
export type SpotTwoSides = z.infer<typeof spotTwoSidesSchema>;

/**
 * `summary`: the running spot TWAP orders. `orderedUsd` is their whole size and `leftUsd` what is left (estimate), both
 * at today's prices and over the orders that have one; `unpricedOrders` are counted in `orders` and in no dollar figure.
 * `ofVolume` sets the ordered dollars of the pairs that have both a price and a volume (`orderedUsd`) against those
 * pairs' volume of 24 hours (`volume24h`); the other pairs with an order are `pairsLeftOut`. Its `reason` says there is
 * no order, or that those pairs have no volume to set them against.
 */
export const spotFlowSummarySchema = z.object({
  estimatedAt: time,
  orders: count,
  buys: count,
  sells: count,
  wallets: count,
  pairs: count,
  orderedUsd: spotTwoSidesSchema,
  leftUsd: spotTwoSidesSchema,
  unpricedOrders: count,
  ofVolume: z.object({
    ratio,
    reason: z.enum(['no_order', 'no_volume']).nullable(),
    orderedUsd: z.number(),
    volume24h: z.number(),
    pairsLeftOut: count,
  }),
});
export type SpotFlowSummary = z.infer<typeof spotFlowSummarySchema>;

/** One pair with a running order. The dollars are null when the pair has no price (`priceReason`), 0 on a side with no order. */
export const spotFlowPairSchema = z.object({
  pair: spotPairRefSchema,
  buys: count,
  sells: count,
  priceUsd: nullableNumber,
  priceReason: spotPriceUsdReasonSchema.nullable(),
  orderedBuyUsd: nullableNumber,
  orderedSellUsd: nullableNumber,
  /** Estimates, as of `estimatedAt`. */
  leftBuyUsd: nullableNumber,
  leftSellUsd: nullableNumber,
  /** The pair's volume of 24 hours, the figure of the Markets tab. */
  volume24h: nullableNumber,
  volumeReason: spotVolumeReasonSchema.nullable(),
  /** The dollars ordered on the pair (both sides) over its volume. */
  ofVolume: ratio,
  ofVolumeReason: spotOfVolumeReasonSchema.nullable(),
});
export type SpotFlowPair = z.infer<typeof spotFlowPairSchema>;

/**
 * `pairs`: the pairs with a running order, the most left to execute first. `busiest` is the pair with the most left and
 * its share of all that is left (null with nothing priced); `largestOfVolume` the pair whose orders weigh most against
 * its volume (null when none has the ratio).
 */
export const spotFlowPairsSchema = z.object({
  estimatedAt: time,
  rows: z.array(spotFlowPairSchema),
  busiest: z.object({ pair: spotPairRefSchema, share: z.number().min(0).max(1) }).nullable(),
  largestOfVolume: z.object({ pair: spotPairRefSchema, ofVolume: z.number() }).nullable(),
});
export type SpotFlowPairs = z.infer<typeof spotFlowPairsSchema>;

/**
 * The TWAP orders of one status started in the window. `executedUsd` is null for `running` and `waiting`, whose executed
 * amount the source does not report, and when the quote token has no price; `avgMinutes` is the mean length ordered.
 */
export const spotFlowStatusSchema = z.object({
  status: twapStatusGroupSchema,
  orders: count,
  wallets: count,
  executedUsd: nullableNumber,
  avgMinutes: z.number(),
});
export type SpotFlowStatus = z.infer<typeof spotFlowStatusSchema>;

/** Why the orders in error ended so, in the source's words (null: it gives none), the most frequent first. */
const errorReasons = z.array(z.object({ reason: z.string().nullable(), orders: count }));

/** A status with no order has no row. `sz` and `executedSz` are in the pair's base token. */
export const spotFlowPairStatusesSchema = z.object({
  pair: spotPairRefSchema,
  orders: count,
  wallets: count,
  /** Over the orders that ended; null when the quote token has no price. */
  executedUsd: nullableNumber,
  rows: z.array(spotFlowStatusSchema.extend({ sz: z.number(), executedSz: z.number() })),
  errorReasons,
});
export type SpotFlowPairStatuses = z.infer<typeof spotFlowPairStatusesSchema>;

/**
 * `statuses`: what became of the spot TWAP orders STARTED in the window, all pairs together (`total`) and pair by pair,
 * the pair with the most orders first. The window is the last 24 hours before the source was read, or less when the
 * source was cut (`complete` false, `hours`). `total.executedUsd` leaves out the pairs without a price
 * (`unpricedPairs`).
 */
export const spotFlowStatusesSchema = z.object({
  window: z.object({ from: time, to: time, hours: z.number(), complete: z.boolean() }),
  total: z.object({
    orders: count,
    wallets: count,
    executedUsd: z.number(),
    unpricedPairs: count,
    rows: z.array(spotFlowStatusSchema),
    errorReasons,
  }),
  pairs: z.array(spotFlowPairStatusesSchema),
});
export type SpotFlowStatuses = z.infer<typeof spotFlowStatusesSchema>;

const order = z.object({
  twapId: count,
  pair: spotPairRefSchema,
  side: tradeSideSchema,
  wallet: z.string(),
  sz: z.number(),
  minutes: z.number(),
  startedAt: time,
  /** The whole size in dollars at `priceUsd` of now; null without it. */
  orderedUsd: nullableNumber,
});

export const spotRunningOrderSchema = order.extend({
  endsAt: time,
  priceUsd: nullableNumber,
  priceReason: spotPriceUsdReasonSchema.nullable(),
  /** Estimates, as of `estimatedAt`. */
  leftSz: z.number(),
  leftUsd: nullableNumber,
  /** The order's whole size in dollars over its pair's volume of 24 hours. */
  ofVolume: ratio,
  ofVolumeReason: spotOfVolumeReasonSchema.nullable(),
});
export type SpotRunningOrder = z.infer<typeof spotRunningOrderSchema>;

/** An order that ended in error. `executedUsd` is what it had executed (0 when nothing), at the quote token's price of now. */
export const spotErroredOrderSchema = order.extend({ executedUsd: nullableNumber, reason: z.string().nullable() });
export type SpotErroredOrder = z.infer<typeof spotErroredOrderSchema>;

/**
 * `orders`: every running spot order, the most left to execute first (an order with no price last, then the newest).
 * `complete` is false when the source cut its list. `errored`: the orders of the window that ended in error, newest
 * first, at most `perPair` of each pair out of `total`; null on a copy of the source view that does not hold them.
 */
export const spotFlowOrdersSchema = z.object({
  estimatedAt: time,
  complete: z.boolean(),
  rows: z.array(spotRunningOrderSchema),
  errored: z.object({ total: count, perPair: count, rows: z.array(spotErroredOrderSchema) }).nullable(),
});
export type SpotFlowOrders = z.infer<typeof spotFlowOrdersSchema>;

/**
 * One large trade: one line a trade. `side` is the side that took liquidity (null when the feed did not say);
 * `valueUsd` at the quote token's price when the trade came in.
 */
export const spotLargeTradeSchema = z.object({
  tid: z.number(),
  time,
  pair: spotPairRefSchema,
  side: tradeSideSchema.nullable(),
  px: z.number(),
  valueUsd: z.number(),
  buyer: z.string().nullable(),
  seller: z.string().nullable(),
});
export type SpotFlowLargeTrade = z.infer<typeof spotLargeTradeSchema>;

const tally = z.object({ trades: count, usd: z.number() });
const holes = z.array(z.object({ from: time, to: time.nullable() }));

/** The trades of `floorUsd` and more. A class holds the classes above it. `takerUnknown`: no fill said who took. */
export const spotLargeClassSchema = z.object({
  floorUsd: z.number(),
  trades: count,
  volumeUsd: z.number(),
  takerBuy: tally,
  takerSell: tally,
  takerUnknown: tally,
  largest: spotLargeTradeSchema.nullable(),
  /** The newest trades of the class, newest first, `rows` at most. */
  newest: z.array(spotLargeTradeSchema),
  /** The pairs with the most dollars, at most 10. */
  pairs: z.array(z.object({ pair: spotPairRefSchema, trades: count, volumeUsd: z.number(), takerBuyUsd: z.number(), takerSellUsd: z.number() })),
});
export type SpotFlowLargeClass = z.infer<typeof spotLargeClassSchema>;

/**
 * `large`: the large trades of the last 24 hours, one class per size (the value of one fill of the trade). The counts and
 * volumes are those of the trades SEEN: they are those of the whole window only when `coverage.complete`. `coverage`: the window asked (`from`, `to`),
 * the first instant of it that was listened to (`seenFrom`), whether the live fills are coming in (`listening`; `to` is
 * the moment they stopped when not), whether the cap on the trades kept dropped some of the window (`capped`) and the
 * times inside the window when nothing was listened to (`holes`, `to` null: still not).
 */
export const spotFlowLargeSchema = z.object({
  /** The most trades a class lists in `newest`. */
  perClass: count,
  coverage: z.object({
    from: time,
    to: time,
    seenFrom: time,
    complete: z.boolean(),
    listening: z.boolean(),
    capped: z.boolean(),
    holes,
  }),
  classes: z.array(spotLargeClassSchema),
});
export type SpotFlowLarge = z.infer<typeof spotFlowLargeSchema>;

/** A trade of a pair's latest: `valueUsd` at the quote token's price of now, null without one. */
export const spotFlowTradeSchema = z.object({
  tid: z.number(),
  time,
  side: tradeSideSchema.nullable(),
  px: z.number(),
  sz: z.number(),
  valueUsd: nullableNumber,
  buyer: z.string().nullable(),
  seller: z.string().nullable(),
});
export type SpotFlowTrade = z.infer<typeof spotFlowTradeSchema>;

/**
 * `latest`: the latest trades of the pairs with the most volume in 24 hours, `perPair` of each, newest first. Each pair
 * covers its own span, from seconds to hours: these are samples, so no total and no ratio is made of them. `since` is
 * when the trades started being listened to; `holes` the latest times they were not.
 */
export const spotFlowLatestSchema = z.object({
  perPair: count,
  pairs: z.array(z.object({ pair: spotPairRefSchema, volume24h: nullableNumber, volumeReason: spotVolumeReasonSchema.nullable(), trades: z.array(spotFlowTradeSchema) })),
  since: time,
  listening: z.boolean(),
  holes,
});
export type SpotFlowLatest = z.infer<typeof spotFlowLatestSchema>;

export const spotOrderFlowSchema = z.object({
  /** When the answer was built: the instant of every `estimatedAt`. */
  asOf: time,
  summary: blockSchema(spotFlowSummarySchema),
  pairs: blockSchema(spotFlowPairsSchema),
  statuses: blockSchema(spotFlowStatusesSchema),
  orders: blockSchema(spotFlowOrdersSchema),
  large: blockSchema(spotFlowLargeSchema),
  latest: blockSchema(spotFlowLatestSchema),
});
export type SpotOrderFlow = z.infer<typeof spotOrderFlowSchema>;
