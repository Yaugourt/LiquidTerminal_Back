import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { spotCapReasonSchema, SPOT_CAP_REASONS } from './overview';

/**
 * What `GET /spot/tokens` answers inside the standard `{ success: true, data }` envelope: the figures of the Spot Tokens
 * tab, one block per panel, every token in one answer (the search, the filters and the sorts are the page's). The
 * envelope of a block, the model and the market cap rule are those of `overview.ts`.
 *
 * Units: volumes and market caps are US dollars, a price is US dollars (USDC) for one token, supplies and balances are
 * in the token itself, shares are fractions, times are epoch milliseconds. A figure that cannot be known is `null` with
 * its reason beside it, never 0; a true zero stays 0. A "base token" is the base of at least one pair: only those have a
 * price, a volume and a supply in the market reading. A token is identified by its `index`: two may carry one name.
 */

const time = z.number().int();
const count = z.number().int().min(0);
const share = z.number().min(0).max(1);
const nullableNumber = z.number().nullable();

/** Why there is no volume: in no pair; only ever the quote of its pairs; no pair of it priced; nothing known of them. */
export const spotTokenVolumeReasonSchema = z.enum(['no_pair', 'quote_only', 'unpriced_quote', 'no_context']);
/** Why there is no price: as for the volume; no pair against USDC; its book has no best bid and ask. */
export const spotTokenPriceReasonSchema = z.enum(['no_pair', 'quote_only', 'no_usdc_pair', 'no_context', 'no_mid']);
/** Why there is no supply: the market reading gives one to base tokens only; the figure is the technical maximum. */
export const spotTokenSupplyReasonSchema = z.enum(['no_pair', 'quote_only', 'no_context', 'placeholder_supply']);
/**
 * Why there is no deployer: the token's details are not read yet; Hyperliquid gives none for it; they are read and name
 * no deployer (the tokens Hyperliquid made itself).
 */
export const spotDeployerReasonSchema = z.enum(['details_unread', 'no_details', 'no_deployer']);

/**
 * One token. `pairs` counts those it is in, as base or quote; `basePairs` those it is the base of.
 *
 * `volume24h` adds the pairs it is the base of (0 is "no trade"), `price` is the mid of its most traded pair against
 * USDC, `supply` is Hyperliquid's circulating supply (of a bridged token: that of the asset it mirrors).
 *
 * `marketCap` is supply x price, given only when the supply can be checked; else `capReason` is the first reason that
 * holds, in the one order of `SPOT_CAP_REASONS`: it is also what the supply stands on (null is "holder list read").
 * `ageDays` is given while the token is under 60 days old. `bridged` is null while its details are not read.
 *
 * The holder facts are those of the token's list when one was read in the last 48 hours, all null otherwise:
 * `holderAddress` the largest holder, `holderShare` its balance over the balances held by all holders, `holderIsSystem`
 * whether it is the token's system address, `heldOutside` what all the other holders hold, `systemHeld` what the system
 * address holds (0 when not among the holders read), `holderListAt` when the list was made. `deployedAt` is null when the
 * details give no deploy time, and when they are not read.
 */
export const spotTokenRowSchema = z.object({
  index: count,
  tokenId: z.string(),
  name: z.string(),
  /** The longer name Hyperliquid gives some tokens ("Unit Bitcoin" for UBTC), for the search. */
  fullName: z.string().nullable(),
  pairs: count,
  basePairs: count,
  volume24h: nullableNumber,
  volumeReason: spotTokenVolumeReasonSchema.nullable(),
  price: nullableNumber,
  priceReason: spotTokenPriceReasonSchema.nullable(),
  supply: nullableNumber,
  supplyReason: spotTokenSupplyReasonSchema.nullable(),
  marketCap: nullableNumber,
  capReason: spotCapReasonSchema.nullable(),
  ageDays: count.nullable(),
  bridged: z.boolean().nullable(),
  deployer: z.string().nullable(),
  deployedAt: time.nullable(),
  deployerReason: spotDeployerReasonSchema.nullable(),
  holderAddress: z.string().nullable(),
  holderShare: share.nullable(),
  holderIsSystem: z.boolean().nullable(),
  heldOutside: nullableNumber,
  systemHeld: nullableNumber,
  holderListAt: time.nullable(),
});
export type SpotTokenRow = z.infer<typeof spotTokenRowSchema>;

/** `tokens`: every listed token, the most traded first, then those without a volume. */
export const spotTokensListSchema = z.object({ rows: z.array(spotTokenRowSchema) });
export type SpotTokensList = z.infer<typeof spotTokensListSchema>;

/**
 * `glance`: the ribbon, the counts no other block holds (the caps verified and the placeholder supplies are rows of
 * `basis`, the bridged volume is in `bridged`).
 */
export const spotTokensGlanceSchema = z.object({
  /** Every listed token, and those in at least one pair, as base or quote. */
  tokens: z.object({ total: count, withPair: count }),
  /** The base tokens, and those with a trade in 24 hours. */
  base: z.object({ total: count, traded: count }),
  /**
   * The holder lists the rows carry, those whose largest holder has more than half of the balances, and when the oldest
   * and the newest of them were made. Null while the holder checks are switched off.
   */
  holderLists: z.object({ read: count, overHalf: count, oldestAt: time.nullable(), newestAt: time.nullable() }).nullable(),
  /** The tokens deployed by a bridge deployer, and the base tokens among them. Null while no token's details are read. */
  bridged: z.object({ tokens: count, baseTokens: count, knownDeployers: count }).nullable(),
  /**
   * The distinct addresses that deployed a token, those with one token only, and how the listed tokens stand: `tokens`
   * have a deployer (from their details, or from the past sale of their deploy slot), `withoutDetails` have neither,
   * `unread` are not asked yet (the counts are then floors). Null while no token's record is held.
   */
  deployers: z.object({ addresses: count, oneToken: count, tokens: count, withoutDetails: count, unread: count }).nullable(),
});
export type SpotTokensGlance = z.infer<typeof spotTokensGlanceSchema>;

/**
 * `bridged`: the bridged assets together; their rows are those of `tokens` with `bridged` true. `holderShare` is the
 * smallest and the largest share of the largest holder over the `lists` read among them, null without one.
 */
export const spotTokensBridgedSchema = z.object({
  /**
   * Whether the bridged figures of this answer (this block, `glance.bridged`) and the shares of the deployers can be
   * shown: false while the details of one of the most traded base tokens have not been tried.
   */
  figuresReady: z.boolean(),
  volume24h: z.number(),
  /** Of the whole spot volume of 24 hours. */
  share: share.nullable(),
  holderShare: z.object({ lists: count, min: share, max: share }).nullable(),
  /** The known bridge deployers that have a token, the one with the most base tokens first. */
  deployers: z.array(z.object({ address: z.string(), name: z.string(), tokens: count, baseTokens: count })),
});
export type SpotTokensBridged = z.infer<typeof spotTokensBridgedSchema>;

/**
 * `deployers`: the ten addresses that deployed the most tokens. `name` is given for a known bridge deployer only;
 * `volume24h` adds the volume of its tokens; `lastLaunchAt` is its latest deploy. `topShare` is the part of the tokens
 * with a deployer that these rows launched.
 */
export const spotTokensDeployersSchema = z.object({
  rows: z
    .array(z.object({ address: z.string(), name: z.string().nullable(), tokens: count, baseTokens: count, volume24h: z.number(), lastLaunchAt: time.nullable() }))
    .max(10),
  topShare: share.nullable(),
});
export type SpotTokensDeployers = z.infer<typeof spotTokensDeployersSchema>;

/** What a market cap stands on: a holder list read, or the reason there is none. */
export const spotSupplyBasisSchema = z.enum(['verified', ...SPOT_CAP_REASONS]);
export type SpotSupplyBasis = z.infer<typeof spotSupplyBasisSchema>;

/**
 * `basis`: the base tokens by what their market cap stands on, `verified` first (their number is the number of caps
 * given), then the reasons in the order of the rule; a basis without a token has no row. `rules` are the constants of
 * the rule and of the holder lists read.
 */
export const spotTokensBasisSchema = z.object({
  rules: z.object({
    /** A token's holder list is read from this volume in 24 hours, `holderLists` lists at most. */
    holderListMinVolumeUsd: z.number(),
    holderLists: count,
    /** A largest holder with more than this share: no cap. */
    oneHolderShare: share,
    /** The circulating supply still counts the system address's tokens when within this share of the total supply. */
    reserveSupplyGap: share,
    /** A token younger than this is new: no cap. */
    newTokenDays: count,
  }),
  rows: z.array(z.object({ basis: spotSupplyBasisSchema, tokens: count, volume24h: z.number(), share: share.nullable() })),
});
export type SpotTokensBasis = z.infer<typeof spotTokensBasisSchema>;

export const spotTokensAnswerSchema = z.object({
  /** When the answer was built. */
  asOf: time,
  glance: blockSchema(spotTokensGlanceSchema),
  tokens: blockSchema(spotTokensListSchema),
  bridged: blockSchema(spotTokensBridgedSchema),
  deployers: blockSchema(spotTokensDeployersSchema),
  basis: blockSchema(spotTokensBasisSchema),
});
export type SpotTokensAnswer = z.infer<typeof spotTokensAnswerSchema>;
