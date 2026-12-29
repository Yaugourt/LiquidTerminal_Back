import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { spotPairRefSchema } from './overview';

/**
 * What `GET /spot/markets` answers inside the standard `{ success: true, data }` envelope: the figures of the Spot
 * Markets tab, one block per panel, every pair in one answer (the filters, the search and the sorts are the page's).
 * The envelope of a block, the model, the units and the pair names are those of `overview.ts`.
 *
 * Units: volumes, depths and order sizes are US dollars (a figure in a quote token times that token's price against
 * USDC); changes and shares are fractions, and a share of volume is a share of the whole spot volume of 24 hours;
 * spreads and costs are basis points of the mid price; times are epoch milliseconds. A figure that cannot be known is
 * `null` with its reason beside it, never 0; a true zero stays 0.
 */

const time = z.number().int();
const count = z.number().int().min(0);
const share = z.number().min(0).max(1);
const nullableNumber = z.number().nullable();

/** `glance`: the ribbon. `traded` and `idle` leave out the pairs of which nothing is known (no context). */
export const spotMarketsGlanceSchema = z.object({
  pairs: z.object({ total: count, traded: count, idle: count, withPrice: count, withoutPrice: count }),
  volume24h: z.number(),
  largestPair: spotPairRefSchema.extend({ volume24h: z.number() }).nullable(),
  /** The pairs with at least `minVolumeUsd` of volume in 24 hours. */
  large: z.object({ minVolumeUsd: z.number(), pairs: count, volume24h: z.number() }),
});
export type SpotMarketsGlance = z.infer<typeof spotMarketsGlanceSchema>;

/**
 * `days`: the volume of the whole market by complete UTC day, the oldest first: the pairs of `series` one by one (the
 * largest over the days given, the largest first) and every other pair read summed in `rest`. `series` of a point is in
 * the order of `series`. A day's volume of a pair is the base volume of its daily candle times the close, an
 * approximation. `pairsRead` of `pairsTotal` pairs have their candles: the days are those of the whole market only when
 * the two are equal.
 */
export const spotMarketsDaysSchema = z.object({
  series: z.array(spotPairRefSchema),
  points: z.array(z.object({ at: time, series: z.array(z.number()), rest: z.number() })),
  /** How many of the pairs read are summed in `rest`. */
  restPairs: count,
  pairsRead: count,
  pairsTotal: count,
});
export type SpotMarketsDays = z.infer<typeof spotMarketsDaysSchema>;

/**
 * `breadth`: per complete UTC day, the oldest first, how many pairs had at least `minVolumeUsd` of volume and the part of
 * the day's volume made by its `topPairs` largest pairs (chosen again each day). Same days, same pairs and same
 * approximation as `days`. Only the pairs listed today are held: a pair delisted since is missing from the past days.
 * Both figures are null on a day on which no pair read has any volume: the day is not read, not empty. While `pairsRead`
 * is under `pairsTotal`, a count is a floor and a share is of the pairs read.
 */
export const spotMarketsBreadthSchema = z.object({
  minVolumeUsd: z.number(),
  topPairs: count,
  points: z.array(z.object({ at: time, pairsAbove: count.nullable(), topShare: share.nullable() })),
  pairsRead: count,
  pairsTotal: count,
});
export type SpotMarketsBreadth = z.infer<typeof spotMarketsBreadthSchema>;

/**
 * `brackets`: the traded pairs by size of their volume of 24 hours, the largest bracket first. A bracket holds
 * `minUsd` <= volume < `maxUsd` (`maxUsd` null for the first).
 */
export const spotMarketsBracketsSchema = z.object({
  rows: z.array(z.object({ minUsd: z.number(), maxUsd: nullableNumber, pairs: count, volume24h: z.number(), share: share.nullable() })),
  /** How many of the largest pairs make at least half of the volume; null without volume. */
  halfPairs: count.nullable(),
  /** Pairs with a mid price and no trade in 24 hours. */
  pricedNoTrade: count,
  /** Traded pairs in no bracket because their quote token has no price against USDC. */
  unpricedPairs: count,
});
export type SpotMarketsBrackets = z.infer<typeof spotMarketsBracketsSchema>;

/**
 * Why a pair of the books panel has no figure from a book: it has not been read; its last read failed and none is held;
 * or the book read has no best bid under its best ask.
 */
export const SPOT_BOOK_REASONS = ['not_read', 'read_failed', 'no_two_sides'] as const;
export const spotBookReasonSchema = z.enum(SPOT_BOOK_REASONS);
export type SpotBookReason = z.infer<typeof spotBookReasonSchema>;

/**
 * Why there is no cost of the order: the levels read stop at the number the venue gives and do not hold it (the book may
 * hold more beyond them), or the whole side of the book holds less than the order.
 */
export const SPOT_COST_REASONS = ['beyond_levels_read', 'book_too_small'] as const;
export const spotCostReasonSchema = z.enum(SPOT_COST_REASONS);
export type SpotCostReason = z.infer<typeof spotCostReasonSchema>;

/**
 * What one order book gives. `spreadBp`: best ask less best bid, over the mid. `depthUsd`: the dollars resting within
 * the band of the mid, bids and asks added; `depthAtLeast` when the levels read stop inside the band, the depth is then
 * at least that; a depth of 0 says why in `depthReason`. `buyBp` and `sellBp`: the average price of an order of the
 * named size against the mid, per side; `costBp` is the worse of the two, null when a side cannot absorb the order.
 */
export const spotBookFiguresSchema = z.object({
  spreadBp: nullableNumber,
  depthUsd: nullableNumber,
  depthAtLeast: z.boolean(),
  depthReason: z.literal('no_order_in_band').nullable(),
  buyBp: nullableNumber,
  sellBp: nullableNumber,
  costBp: nullableNumber,
  costReason: spotCostReasonSchema.nullable(),
});
export type SpotBookFigures = z.infer<typeof spotBookFiguresSchema>;

/**
 * One pair of `books`. `readAt` and `source` are those of its book; `reason` says why the figures are all null, and is
 * null when they come from a book.
 */
export const spotBookRowSchema = spotPairRefSchema.extend({
  bridged: z.boolean().nullable(),
  volume24h: z.number(),
  readAt: time.nullable(),
  source: z.enum(['hyperliquid', 'hypedexer']).nullable(),
  reason: spotBookReasonSchema.nullable(),
  ...spotBookFiguresSchema.shape,
});
export type SpotBookRow = z.infer<typeof spotBookRowSchema>;

/**
 * `books`: the order books of the pairs with the most volume in 24 hours, the most traded first, and what they say
 * together. `rules` are the constants the figures are made with.
 */
export const spotMarketsBooksSchema = z.object({
  rules: z.object({
    /** How many pairs are read, those with the most volume. */
    pairs: count,
    /** Levels read per side. */
    levels: count,
    orderUsd: z.number(),
    bandBp: z.number(),
    /** A spread under this counts as tight in `summary`. */
    tightBp: z.number(),
    /** Each pair's book is read again this often. */
    everyMs: z.number().int(),
  }),
  rows: z.array(spotBookRowSchema),
  summary: z.object({
    /** Pairs of `rows` with a spread, and their volume of 24 hours: what `tight` is a part of. */
    pairsRead: count,
    volume24h: z.number(),
    /** The volume of all the pairs of `rows` over the whole spot volume. */
    shareOfSpot: share.nullable(),
    tight: z.object({ pairs: count, volume24h: z.number(), share: share.nullable() }),
    /** Books that cannot absorb the order on one side. */
    cannotAbsorb: count,
    tightest: spotPairRefSchema.extend({ spreadBp: z.number() }).nullable(),
    widest: spotPairRefSchema.extend({ spreadBp: z.number() }).nullable(),
    /** The oldest and the newest read among the books shown. */
    readFrom: time.nullable(),
    readTo: time.nullable(),
  }),
});
export type SpotMarketsBooks = z.infer<typeof spotMarketsBooksSchema>;

/** `no_context`: the venue's reading says nothing of the pair. `no_mid`: its book has no best bid and ask. */
export const spotPriceReasonSchema = z.enum(['no_context', 'no_mid']);
/** `no_trade`: no trade in 24 hours. `no_previous_price`: one of the two mark prices is missing. */
export const spotChangeReasonSchema = z.enum(['no_context', 'no_trade', 'no_previous_price']);
/** `unpriced_quote`: the quote token has no price against USDC. */
export const spotVolumeReasonSchema = z.enum(['no_context', 'unpriced_quote']);

/**
 * One pair of the directory. `price` is the mid of its book, in the quote token. `change24h` is the mark price against
 * the mark price of 24 hours before, for a traded pair. `fullName` is the longer name Hyperliquid gives the base token
 * ("Unit Bitcoin" for UBTC), for the search. `bridged` and `traded` are null when not known.
 */
export const spotPairRowSchema = spotPairRefSchema.extend({
  fullName: z.string().nullable(),
  bridged: z.boolean().nullable(),
  traded: z.boolean().nullable(),
  price: nullableNumber,
  priceReason: spotPriceReasonSchema.nullable(),
  change24h: nullableNumber,
  changeReason: spotChangeReasonSchema.nullable(),
  volume24h: nullableNumber,
  volumeReason: spotVolumeReasonSchema.nullable(),
  share: share.nullable(),
});
export type SpotPairRow = z.infer<typeof spotPairRowSchema>;

/** `pairs`: every listed pair, the most traded first. */
export const spotMarketsPairsSchema = z.object({ rows: z.array(spotPairRowSchema) });
export type SpotMarketsPairs = z.infer<typeof spotMarketsPairsSchema>;

export const spotMarketsSchema = z.object({
  /** When the answer was built. */
  asOf: time,
  glance: blockSchema(spotMarketsGlanceSchema),
  days: blockSchema(spotMarketsDaysSchema),
  breadth: blockSchema(spotMarketsBreadthSchema),
  brackets: blockSchema(spotMarketsBracketsSchema),
  books: blockSchema(spotMarketsBooksSchema),
  pairs: blockSchema(spotMarketsPairsSchema),
});
export type SpotMarkets = z.infer<typeof spotMarketsSchema>;
