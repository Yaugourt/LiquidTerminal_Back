import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * What `GET /spot/overview` answers inside the standard `{ success: true, data }` envelope: the figures of the Spot
 * Overview, one block per panel. The envelope of a block is that of the Perpetuals Overview: `data` is null exactly when
 * `status` is `unavailable`, absence is `null`, a true zero stays 0.
 *
 * Units: volumes are US dollars (the pair's notional times the price of its quote token against USDC); changes and shares
 * are fractions, and every share is a share of the whole spot volume; auction prices are HYPE; times are epoch
 * milliseconds; a day is a UTC day named by its first instant.
 *
 * A token is identified by its `index`, a pair by its `coin` (`PURR/USDC` or `@107`): two tokens may carry the same name.
 * Names are the ones Hyperliquid gives (UBTC stays UBTC).
 */

const time = z.number().int();
const count = z.number().int().min(0);
const share = z.number().min(0).max(1);
const nullableNumber = z.number().nullable();

export const spotTokenRefSchema = z.object({ index: count, name: z.string() });
export type SpotTokenRef = z.infer<typeof spotTokenRefSchema>;

/** `name` is what a reader sees: `HYPE/USDC`. */
export const spotPairRefSchema = z.object({ coin: z.string(), name: z.string(), base: spotTokenRefSchema, quote: spotTokenRefSchema });
export type SpotPairRef = z.infer<typeof spotPairRefSchema>;

/**
 * Why a token has no verified market cap, in the ONE order in which the reasons are tried (the first that holds is given,
 * on every page of the section): its details were not read; its supply is the technical maximum; it is a bridged asset; it
 * is younger than 60 days; it has no price against USDC; its holders were not read; its system address holds tokens that
 * the circulating supply still counts; one holder has more than half of the balances.
 */
export const SPOT_CAP_REASONS = ['details_unread', 'placeholder_supply', 'bridged', 'new_token', 'no_price', 'holders_unread', 'system_reserve', 'one_holder'] as const;
export const spotCapReasonSchema = z.enum(SPOT_CAP_REASONS);
export type SpotCapReason = z.infer<typeof spotCapReasonSchema>;

/** `usd` is null exactly when `reason` is not. `largestHolderShare` is given with `one_holder` and `system_reserve`. */
export const spotMarketCapSchema = z.object({ usd: nullableNumber, reason: spotCapReasonSchema.nullable(), largestHolderShare: share.nullable() });
export type SpotMarketCap = z.infer<typeof spotMarketCapSchema>;

/** `glance`: the spot market over 24 hours. `activePairs` traded; `hype` adds up every pair whose base is HYPE. */
export const spotGlanceSchema = z.object({
  volume24h: z.number(),
  largestPair: spotPairRefSchema.extend({ volume24h: z.number() }).nullable(),
  pairs: z.object({ total: count, active: count }),
  tokens: z.object({ total: count, withPair: count }),
  hype: z.object({ volume24h: z.number(), share: share.nullable(), pairs: count }),
  top5: z.object({ tokens: z.array(spotTokenRefSchema), volume24h: z.number(), share: share.nullable() }),
});
export type SpotGlance = z.infer<typeof spotGlanceSchema>;

/**
 * `fees`: what the spot market paid in fees over the last 24 hours, from the cumulative counters of the public fee
 * series: `from` and `to` are the instants of the two readings the difference is made of.
 */
export const spotFeesSchema = z.object({ from: time, to: time, spotUsd: z.number(), shareOfAllFees: share.nullable() });
export type SpotFees = z.infer<typeof spotFeesSchema>;

/**
 * `days`: the complete UTC days, the oldest first, the day in progress never in it. The volume of a pair on a day is the
 * base volume of its daily candle times the close: an approximation of the dollar volume. `pairsRead` of `pairsTotal`
 * pairs have their candles: the totals are those of the whole market only when the two are equal.
 */
export const spotDaysSchema = z.object({
  points: z.array(z.object({ at: time, hypeUsdc: z.number(), others: z.number() })),
  pairsRead: count,
  pairsTotal: count,
});
export type SpotDays = z.infer<typeof spotDaysSchema>;

const moverSchema = spotPairRefSchema.extend({ price: z.number(), change24h: z.number(), volume24h: z.number() });
export type SpotMover = z.infer<typeof moverSchema>;

/** `movers`: per minimum volume, the pairs counted and the five largest rises and falls (mark against the mark 24 h before). */
export const spotMoversSchema = z.object({
  floors: z.array(z.object({ minVolumeUsd: z.number(), counted: count, up: count, down: count, flat: count, gainers: z.array(moverSchema).max(5), losers: z.array(moverSchema).max(5) })),
});
export type SpotMovers = z.infer<typeof spotMoversSchema>;

/** `tokens`: the ten tokens with the most volume over all their pairs. `ageDays` is given while the token is under 60 days old. */
export const spotTokensSchema = z.object({
  rows: z.array(
    z.object({ token: spotTokenRefSchema, volume24h: z.number(), share: share.nullable(), cumulativeShare: share.nullable(), bridged: z.boolean().nullable(), ageDays: count.nullable(), marketCap: spotMarketCapSchema })
  ).max(10),
  volume24h: z.number(),
  share: share.nullable(),
  verifiedCaps: count,
  /** When the oldest holder list used by the caps was read; null when none was. */
  holdersReadAt: time.nullable(),
});
export type SpotTokens = z.infer<typeof spotTokensSchema>;

/** `quotes`: the tokens the pairs are quoted in, the largest first. `priceUsdc` is 1 for USDC. */
export const spotQuotesSchema = z.object({
  rows: z.array(z.object({ token: spotTokenRefSchema, pairs: count, activePairs: count, volume24h: z.number(), share: share.nullable(), priceUsdc: nullableNumber })),
  /** Pairs left out of every volume because their quote token has no price against USDC. */
  unpricedPairs: count,
});
export type SpotQuotes = z.infer<typeof spotQuotesSchema>;

/**
 * `bridged`: the tokens deployed by a known bridge deployer. `deployerUnread` tokens have not been asked for yet: the
 * count is then a floor. `withoutDetails` tokens are those Hyperliquid gives no details for and no past sale names
 * beyond doubt: none has a pair, so none can weigh on the volume.
 */
export const spotBridgedSchema = z.object({
  /** Whether the figures below can be shown (`bridgedFiguresReady`): false while a much traded token has not been tried. */
  figuresReady: z.boolean(),
  tokens: count,
  activeTokens: count,
  volume24h: z.number(),
  share: share.nullable(),
  knownDeployers: count,
  deployerUnread: count,
  withoutDetails: count,
});
export type SpotBridged = z.infer<typeof spotBridgedSchema>;

/**
 * `deploys`: the eight tokens with the highest indexes. `read` is false when nothing is known of the token's deploy (not
 * asked yet, or Hyperliquid gives no details and the sale list does not name it without doubt): `paidHype`, `deployedAt`
 * and `deployer` are then null and must read "not read", never 0. For a token without details that exactly one sale
 * names (and no other token has its name), the registry holds the three from that sale. `volume24h` is null without a
 * pair.
 */
export const spotDeploysSchema = z.object({
  rows: z.array(z.object({ token: spotTokenRefSchema, read: z.boolean(), hasPair: z.boolean(), paidHype: nullableNumber, deployedAt: time.nullable(), deployer: z.string().nullable(), volume24h: nullableNumber })).max(8),
});
export type SpotDeploys = z.infer<typeof spotDeploysSchema>;

/**
 * `auction`: the slot of the spot deploy auction. `priceHype` is null once the slot is sold; `soldHype` is then what was
 * paid. `sales30d` counts the sales of the last 30 days and `atFloor30d` those paid at the floor; both null when the list
 * of sales has no copy.
 */
export const spotAuctionSchema = z.object({
  startAt: time,
  endAt: time,
  startHype: z.number(),
  priceHype: nullableNumber,
  soldHype: nullableNumber,
  floorHype: z.number(),
  sales30d: count.nullable(),
  atFloor30d: count.nullable(),
});
export type SpotAuction = z.infer<typeof spotAuctionSchema>;

export const spotOverviewSchema = z.object({
  /** When the answer was built. */
  asOf: time,
  glance: blockSchema(spotGlanceSchema),
  fees: blockSchema(spotFeesSchema),
  days: blockSchema(spotDaysSchema),
  movers: blockSchema(spotMoversSchema),
  tokens: blockSchema(spotTokensSchema),
  quotes: blockSchema(spotQuotesSchema),
  bridged: blockSchema(spotBridgedSchema),
  deploys: blockSchema(spotDeploysSchema),
  auction: blockSchema(spotAuctionSchema),
});
export type SpotOverview = z.infer<typeof spotOverviewSchema>;
