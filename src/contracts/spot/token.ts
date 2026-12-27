import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { spotTradeSchema } from './fills';
import { spotBookFiguresSchema, spotBookReasonSchema, spotPairRowSchema, spotChangeReasonSchema, spotPriceReasonSchema, spotVolumeReasonSchema } from './markets';
import { spotMarketCapSchema, spotPairRefSchema, spotTokenRefSchema } from './overview';
import { spotDeployerReasonSchema, spotTokenSupplyReasonSchema, spotTokenVolumeReasonSchema } from './tokens';

/**
 * What `GET /spot/token/:index` and `GET /spot/token/:index/candles` answer inside the standard
 * `{ success: true, data }` envelope: the page of one Spot token. The envelope of a block, the model, the units, the
 * reasons and the market cap rule are those of `overview.ts`, `markets.ts` and `tokens.ts`.
 *
 * A token is asked for by its index. The order book itself is not here (the page follows the public `/ws` `l4book` of
 * the pair), nor the holders (`GET /market/holders/:token` with `head.holdersName`).
 */

const time = z.number().int();
const count = z.number().int().min(0);
const share = z.number().min(0).max(1);
const nullableNumber = z.number().nullable();

/**
 * `head`: who the token is and what it weighs. `pair` is the coin of its most traded pair as base (null when it is the
 * base of none), the pair the page opens on. `volume24h` adds every pair it is the base of; `marketCap` is the rule of
 * the whole section. `price` is in US dollars, from its USDC pair. `holdersName` is the name to ask the holder list
 * with, null when two listed tokens share it.
 */
export const spotTokenHeadSchema = z.object({
  token: spotTokenRefSchema,
  tokenId: z.string(),
  fullName: z.string().nullable(),
  bridged: z.boolean().nullable(),
  /** One of its pairs is named by the venue as `BASE/QUOTE` and not `@n`. */
  canonical: z.boolean(),
  placeholderSupply: z.boolean(),
  /** Where the token crosses to HyperEVM: balances held there are the token's reserve, not a person's. */
  systemAddress: z.string(),
  holdersName: z.string().nullable(),
  basePairs: count,
  quotePairs: count,
  pair: z.string().nullable(),
  price: nullableNumber,
  priceReason: z.enum(['no_pair', 'quote_only', 'no_usdc_pair', 'no_context', 'no_mid']).nullable(),
  volume24h: nullableNumber,
  volumeReason: spotTokenVolumeReasonSchema.nullable(),
  marketCap: spotMarketCapSchema,
});
export type SpotTokenHead = z.infer<typeof spotTokenHeadSchema>;

/**
 * What the order books copy gives of one pair (the copy of `GET /spot/markets`): `reason` is `not_read` for a pair
 * outside the pairs read, and every figure is then null.
 */
export const spotTokenBookSchema = z.object({
  readAt: time.nullable(),
  source: z.enum(['hyperliquid', 'hypedexer']).nullable(),
  reason: spotBookReasonSchema.nullable(),
  ...spotBookFiguresSchema.shape,
});
export type SpotTokenBook = z.infer<typeof spotTokenBookSchema>;

/**
 * One pair with the token as base. `price` is in the quote token, `volumeQuote` too; `shareOfToken` is its part of the
 * token's volume, and `thin` says a pair under 1% of it or under $10,000 in 24 hours (null when its volume is unknown).
 */
export const spotTokenPairSchema = spotPairRefSchema.extend({
  price: spotPairRowSchema.shape.price,
  priceReason: spotPriceReasonSchema.nullable(),
  change24h: nullableNumber,
  changeReason: spotChangeReasonSchema.nullable(),
  volumeQuote: nullableNumber,
  volume24h: nullableNumber,
  volumeReason: spotVolumeReasonSchema.nullable(),
  shareOfToken: share.nullable(),
  thin: z.boolean().nullable(),
  /** Price of the quote token in US dollars, what the dollar figures of the trades are made with; null without one. */
  quoteUsd: nullableNumber,
  book: spotTokenBookSchema,
});
export type SpotTokenPair = z.infer<typeof spotTokenPairSchema>;

/** `pairs`: the pairs the token is the base of, the most traded first; empty when it is the base of none. */
export const spotTokenPairsSchema = z.object({
  rules: z.object({ thinShare: share, thinVolumeUsd: z.number(), orderUsd: z.number(), bandBp: z.number(), booksRead: count }),
  rows: z.array(spotTokenPairSchema),
});
export type SpotTokenPairs = z.infer<typeof spotTokenPairsSchema>;

/** `quoteOf`: the pairs the token is the quote of, those with the most volume shown. */
export const spotTokenQuoteOfSchema = z.object({
  pairs: count,
  traded: count,
  volume24h: z.number(),
  rows: z.array(spotPairRefSchema.extend({ volume24h: nullableNumber, share: share.nullable() })),
});
export type SpotTokenQuoteOf = z.infer<typeof spotTokenQuoteOfSchema>;

/** A trade of the list: `side` is the side that took liquidity (null when not known), `valueUsd` at the quote's price now. */
export const spotTokenTradeSchema = z.object({
  tid: spotTradeSchema.shape.tid,
  time,
  side: spotTradeSchema.shape.takerSide,
  px: z.number(),
  sz: z.number(),
  valueUsd: nullableNumber,
});
export type SpotTokenTrade = z.infer<typeof spotTokenTradeSchema>;

/**
 * `trades`: the latest trades of each pair of `pairs`, the newest first, as the live fills gave them. `since` is when
 * the trades started being listened to; `holes` are the latest times they were not (`to` null: still not), and a trade
 * of then is missing from the list.
 */
export const spotTokenTradesSchema = z.object({
  /** Trades given per pair at most. */
  perPair: count,
  rows: z.array(z.object({ coin: z.string(), trades: z.array(spotTokenTradeSchema) })),
  since: time,
  listening: z.boolean(),
  holes: z.array(z.object({ from: time, to: time.nullable() })),
});
export type SpotTokenTrades = z.infer<typeof spotTokenTradesSchema>;

/**
 * `supply`: what exists and what circulates, in the token. `circulating` is the market reading's (of a pair of the
 * token), or the details' for a token that is the base of none. `max`, `total` and `futureEmissions` are those of its
 * details, read at `detailsReadAt`. `maxSupplyNotSet`: the details give a maximum of 0.
 */
export const spotTokenSupplySchema = z.object({
  circulating: nullableNumber,
  circulatingReason: z.enum([...spotTokenSupplyReasonSchema.options, 'details_unread']).nullable(),
  circulatingFrom: z.enum(['market', 'details']).nullable(),
  max: nullableNumber,
  total: nullableNumber,
  futureEmissions: nullableNumber,
  maxSupplyNotSet: z.boolean().nullable(),
  detailsReadAt: time.nullable(),
});
export type SpotTokenSupply = z.infer<typeof spotTokenSupplySchema>;

/**
 * `origin`: where the token came from. `from` says what the deployer and the date were read in: the token's details, or
 * the past sale of its deploy slot. `deployGas` is in USDC before the HYPE auctions, in HYPE since; null when none was
 * read. A token whose details name no deployer (`no_deployer`) is one Hyperliquid made itself.
 */
export const spotTokenOriginSchema = z.object({
  from: z.enum(['details', 'sale']).nullable(),
  deployer: z.string().nullable(),
  deployerReason: spotDeployerReasonSchema.nullable(),
  deployedAt: time.nullable(),
  /** Days since the deploy while the token is new (under 60); null after. */
  ageDays: count.nullable(),
  deployGas: nullableNumber,
  deployGasUnit: z.enum(['HYPE', 'USDC']).nullable(),
  /** Addresses that received a genesis balance; null while the details are not read. */
  genesisAddresses: count.nullable(),
  /** Share of the token's trading fees that goes to its deployer. */
  feeShare: z.number().min(0).nullable(),
  /** The token's contract on HyperEVM; null when the venue lists none. */
  evmContract: z.string().nullable(),
  bridged: z.boolean().nullable(),
});
export type SpotTokenOrigin = z.infer<typeof spotTokenOriginSchema>;

/**
 * `perp`: the perpetual of the same asset, null when there is none. `match`: it has the token's name, or it is the asset
 * a Unit token mirrors (UBTC, BTC). `gap` is the mid of the token's USDC pair over the perpetual's mid, less 1, both
 * from the pollers' copies (`spotAt`, `perpAt`); it is given only up to 5%: past it the two are not compared.
 */
export const spotTokenPerpSchema = z.object({
  perp: z
    .object({
      coin: z.string(),
      match: z.enum(['name', 'unit']),
      delisted: z.boolean(),
      maxLeverage: z.number().nullable(),
      perpMid: nullableNumber,
      perpAt: time,
      spotPair: z.string().nullable(),
      spotMid: nullableNumber,
      spotAt: time,
      gap: nullableNumber,
      gapReason: z.enum(['no_spot_price', 'no_perp_price', 'delisted', 'above_limit']).nullable(),
    })
    .nullable(),
  maxGap: share,
});
export type SpotTokenPerp = z.infer<typeof spotTokenPerpSchema>;

export const spotTokenPageSchema = z.object({
  /** When the answer was built. */
  asOf: time,
  head: blockSchema(spotTokenHeadSchema),
  pairs: blockSchema(spotTokenPairsSchema),
  quoteOf: blockSchema(spotTokenQuoteOfSchema),
  trades: blockSchema(spotTokenTradesSchema),
  supply: blockSchema(spotTokenSupplySchema),
  origin: blockSchema(spotTokenOriginSchema),
  perp: blockSchema(spotTokenPerpSchema),
});
export type SpotTokenPage = z.infer<typeof spotTokenPageSchema>;

export const spotCandleIntervalSchema = z.enum(['1h', '1d']);
export type SpotCandleInterval = z.infer<typeof spotCandleIntervalSchema>;

/** One candle: open time, first, highest, lowest and last price in the quote token, volume in the base token, trades. */
export const spotTokenCandleSchema = z.object({ t: time, o: z.number(), h: z.number(), l: z.number(), c: z.number(), v: z.number(), n: count });

export const spotTokenCandlesSchema = z.object({
  token: spotTokenRefSchema,
  pair: spotPairRefSchema,
  interval: spotCandleIntervalSchema,
  /** How far back the candles go. */
  windowMs: count,
  /** The oldest first. A source gives no candle for a span without any, or a flat one: it is passed on as given. */
  candles: blockSchema(z.object({ rows: z.array(spotTokenCandleSchema) })),
});
export type SpotTokenCandles = z.infer<typeof spotTokenCandlesSchema>;
