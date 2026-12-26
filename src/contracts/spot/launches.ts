import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { spotAuctionSchema, spotDeploysSchema, spotTokenRefSchema } from './overview';

/**
 * What `GET /spot/launches` answers inside the standard `{ success: true, data }` envelope: the figures of the Spot
 * Launches tab, one block per panel. The envelope of a block, the model and the references are those of `overview.ts`.
 *
 * Units: prices of a deploy are the gas paid, in HYPE since `sales.data.splitAt` and in USDC before (the two are never
 * added nor converted); a field named `...Hype` is in HYPE; volumes are US dollars; shares are fractions; times are
 * epoch milliseconds, a month is named by its first instant (UTC). A figure that cannot be known is `null`, with its
 * reason beside it or on its block, never 0; a true zero stays 0.
 *
 * THE RULE OF THE SLOTS: one slot every 31 hours, its price falling in a straight line from its start price to the floor
 * of 500 HYPE, a start price twice the price of the previous slot when that one sold, else the floor. The slots are
 * counted back from the open one of the deploy state. A past start price is computed by the rule, never read; a sale
 * whose price differs from the rule by more than 2 % or 1 HYPE is `offRule` and has no computed start price.
 */

const time = z.number().int();
const count = z.number().int().min(0);
const share = z.number().min(0).max(1);
const nullableNumber = z.number().nullable();

/**
 * Why a sale has no token: it is the sale of the token the site no longer lists; its name points at no listed token or
 * at several (or several sales carry it); the market reading the names are matched with is missing.
 */
export const spotSaleTokenReasonSchema = z.enum(['not_listed', 'unmatched', 'market_unread']);
export type SpotSaleTokenReason = z.infer<typeof spotSaleTokenReasonSchema>;

/** A sale of the HYPE era. `token` is null exactly when `tokenReason` is not. A name the sale list gives is never served. */
export const spotSaleRefSchema = z.object({ at: time, paidHype: z.number(), token: spotTokenRefSchema.nullable(), tokenReason: spotSaleTokenReasonSchema.nullable() });
export type SpotSaleRef = z.infer<typeof spotSaleRefSchema>;

/**
 * `auction`: the slot of the deploy state, with the same figures as the `auction` block of the Overview (`priceHype` is
 * null once the slot is sold, `soldHype` is then what was paid; `sales30d` and `atFloor30d` null without the sale list).
 *
 * `slotSale` is the sale of this slot, given once the slot is sold and the list of sales has it. `next` is the slot that
 * follows: expected, not announced (the rule applied to this one). `newest` is the listed token with the highest index,
 * as the first row of the Overview's `deploys`; `lastSale` the latest sale of the list. Both are null without their input.
 */
export const spotLaunchAuctionSchema = spotAuctionSchema.extend({
  slotSale: spotSaleRefSchema.nullable(),
  next: z.object({ startAt: time, startHype: z.number() }),
  newest: spotDeploysSchema.shape.rows.element.nullable(),
  lastSale: spotSaleRefSchema.nullable(),
});
export type SpotLaunchAuction = z.infer<typeof spotLaunchAuctionSchema>;

/**
 * One slot of 31 hours. `startHype` is read for the open slot, computed by the rule for the others, and null when the
 * sale of the slot is off the rule. `sale` is null when nothing was sold in it (yet, for the open one).
 */
export const spotSlotSchema = z.object({ startAt: time, endAt: time, startHype: nullableNumber, sale: spotSaleRefSchema.nullable(), offRule: z.boolean() });
export type SpotSlot = z.infer<typeof spotSlotSchema>;

/**
 * `slots`: the last 14 slots that ended and the open one, the oldest first (the open one last). `slotsWithoutSale`
 * counts the slots started since the last sale, the open one included (0 when the open one is sold);
 * `medianSoldAfterMs` is how far into its slot a sale of the HYPE era came, at the median.
 */
export const spotSlotsSchema = z.object({
  slotMs: time,
  floorHype: z.number(),
  rows: z.array(spotSlotSchema),
  slotsWithoutSale: count,
  medianSoldAfterMs: nullableNumber,
});
export type SpotSlots = z.infer<typeof spotSlotsSchema>;

/** The windows of the figures of the sales: the last 30 or 90 days of the HYPE sales, the HYPE era, the USDC era. */
export const spotLaunchWindowSchema = z.enum(['30d', '90d', 'hype', 'usdc']);
export type SpotLaunchWindow = z.infer<typeof spotLaunchWindowSchema>;

/**
 * `paid`: per window, what the sales paid, in HYPE (USDC for `usdc`). `atFloor` and `aboveFloor` are null in the USDC
 * era, which had no floor; `free` counts its sales at 0 and is null in the others. Median and highest are null without
 * a sale.
 */
export const spotPaidSchema = z.object({
  floorHype: z.number(),
  windows: z.array(
    z.object({
      window: spotLaunchWindowSchema,
      sales: count,
      medianPaid: nullableNumber,
      highest: z.object({ paid: z.number(), at: time }).nullable(),
      totalPaid: z.number(),
      atFloor: count.nullable(),
      aboveFloor: count.nullable(),
      free: count.nullable(),
    })
  ),
});
export type SpotPaid = z.infer<typeof spotPaidSchema>;

/**
 * `months`: per calendar month, the oldest first. `hype`: the slots that ended, counted in the month they started (null
 * without the deploy state, which the slots are counted from). `usdc`: the sales of the USDC era, by month of the sale.
 */
export const spotMonthsSchema = z.object({
  hype: z.array(z.object({ month: time, ended: count, atFloor: count, aboveFloor: count, noSale: count })).nullable(),
  usdc: z.array(z.object({ month: time, sales: count, free: count })),
});
export type SpotMonths = z.infer<typeof spotMonthsSchema>;

/**
 * One price band: `floor` (HYPE, paid at the floor), `free` (USDC, paid 0) or `range`, above the band before it: from
 * `min` (excluded in the first range, which starts above the floor or above 0) to `max` excluded, null for the last.
 */
export const spotBandSchema = z.object({
  kind: z.enum(['floor', 'free', 'range']),
  min: z.number(),
  max: nullableNumber,
  sales: count,
  share: share.nullable(),
  medianPaid: nullableNumber,
});
export type SpotBand = z.infer<typeof spotBandSchema>;

/** `bands`: how many sales of each era paid in each price band. */
export const spotBandsSchema = z.object({
  hype: z.object({ sales: count, bands: z.array(spotBandSchema) }),
  usdc: z.object({ sales: count, bands: z.array(spotBandSchema) }),
});
export type SpotBands = z.infer<typeof spotBandsSchema>;

/** What became of a token: it trades (a pair of it traded in 24 h), has a pair without a trade, or has no pair. */
export const spotOutcomeSchema = z.enum(['trading', 'no_trade', 'no_pair']);
export type SpotOutcome = z.infer<typeof spotOutcomeSchema>;

/**
 * `outcomes`: per window, the listed tokens sold in it by what became of them (`tokens` is their sum). `unmatched` are
 * the sales of the window that no listed token can be given to: they are in no state.
 */
export const spotOutcomesSchema = z.object({
  windows: z.array(z.object({ window: spotLaunchWindowSchema, tokens: count, trading: count, noTrade: count, noPair: count, unmatched: count })),
});
export type SpotOutcomes = z.infer<typeof spotOutcomesSchema>;

/**
 * Why a purchase of a slot was refused, from the message of the refusal: the account is a unified account, the slot was
 * already sold, the offer was under the price of the moment, or a message not met before.
 */
export const spotRefusalCauseSchema = z.enum(['unified_account', 'auction_completed', 'price_too_low', 'other']);
export type SpotRefusalCause = z.infer<typeof spotRefusalCauseSchema>;

/**
 * `refused`: the purchases of a slot among the latest deploy actions (the 50 latest, of every kind: `from` to `to`).
 * `attempts` were made, `refused` of them refused; the causes, the most frequent first, each with at least one attempt.
 */
export const spotRefusedSchema = z.object({
  from: time.nullable(),
  to: time.nullable(),
  actions: count,
  attempts: count,
  refused: count,
  causes: z.array(z.object({ cause: spotRefusalCauseSchema, attempts: count })),
});
export type SpotRefused = z.infer<typeof spotRefusedSchema>;

/**
 * Why a token has no maximum supply: its details are not read yet; Hyperliquid gives none for it (its deployer and date
 * then come from the sale list); the one they give is the technical maximum of a supply, a placeholder.
 */
export const spotMaxSupplyReasonSchema = z.enum(['details_unread', 'no_details', 'placeholder_supply']);
export type SpotMaxSupplyReason = z.infer<typeof spotMaxSupplyReasonSchema>;

/**
 * `unpaired`: the tokens sold in the last 30 days (`since`), those without a pair first, then the latest sale first.
 * `sold` counts the sales of those days, `unmatched` those no listed token can be given to (they have no row).
 * `evmLinked` is null when nothing says so: no contract named, and the token's details not read.
 */
export const spotUnpairedSchema = z.object({
  since: time,
  sold: count,
  unmatched: count,
  withoutPair: count,
  oldestWithoutPairAt: time.nullable(),
  rows: z.array(
    z.object({
      token: spotTokenRefSchema,
      soldAt: time,
      paidHype: z.number(),
      /** The names of the pairs it is the base of (`ABC/USDC`), the most traded first. */
      pairs: z.array(z.string()),
      maxSupply: nullableNumber,
      maxSupplyReason: spotMaxSupplyReasonSchema.nullable(),
      evmLinked: z.boolean().nullable(),
    })
  ),
});
export type SpotUnpaired = z.infer<typeof spotUnpairedSchema>;

/**
 * One sale. `deployerName` is given for a known bridge deployer only. `slot` (HYPE sales, with the deploy state) places
 * the sale in its slot: `soldAfterMs` into it, `startHype` computed by the rule (null off the rule), `ruleHype` what the
 * rule gives at that instant. `outcome` and `volume24h` (all the pairs the token is the base of) are those of the market
 * reading; `volumeReason` says why there is no volume.
 */
export const spotSaleSchema = z.object({
  at: time,
  paid: z.number(),
  currency: z.enum(['HYPE', 'USDC']),
  token: spotTokenRefSchema.nullable(),
  tokenReason: spotSaleTokenReasonSchema.nullable(),
  deployer: z.string(),
  deployerName: z.string().nullable(),
  slot: z.object({ startAt: time, soldAfterMs: time, startHype: nullableNumber, ruleHype: z.number(), offRule: z.boolean() }).nullable(),
  outcome: spotOutcomeSchema.nullable(),
  volume24h: nullableNumber,
  volumeReason: z.enum(['not_listed', 'unmatched', 'no_pair', 'unpriced_quote', 'no_context']).nullable(),
});
export type SpotSale = z.infer<typeof spotSaleSchema>;

/** `sales`: every sale of the list, the latest first; the deploy gas was paid in HYPE from `splitAt`, in USDC before. */
export const spotSalesSchema = z.object({ splitAt: time, rows: z.array(spotSaleSchema) });
export type SpotSales = z.infer<typeof spotSalesSchema>;

export const spotLaunchesAnswerSchema = z.object({
  /** When the answer was built. */
  asOf: time,
  auction: blockSchema(spotLaunchAuctionSchema),
  slots: blockSchema(spotSlotsSchema),
  paid: blockSchema(spotPaidSchema),
  months: blockSchema(spotMonthsSchema),
  bands: blockSchema(spotBandsSchema),
  outcomes: blockSchema(spotOutcomesSchema),
  refused: blockSchema(spotRefusedSchema),
  unpaired: blockSchema(spotUnpairedSchema),
  sales: blockSchema(spotSalesSchema),
});
export type SpotLaunchesAnswer = z.infer<typeof spotLaunchesAnswerSchema>;
