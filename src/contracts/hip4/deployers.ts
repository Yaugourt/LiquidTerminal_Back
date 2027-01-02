import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { hip4AsOfSchema, hip4FeeScaleSummarySchema, hip4GroupSumsSchema } from './digest';

/**
 * What `GET /hip4/deployers` answers inside the standard `{ success: true, data }` envelope: the blocks of the Deployers
 * tab, and the shapes the page of one deployer (`deployer.ts`) shares with it. The envelope of a block (`status`,
 * `readAt`, `source`, `reasons`, `data`) is that of the Perpetuals Overview: `data` is null exactly when `status` is
 * `unavailable`, absence is `null` with a reason, a true zero stays 0.
 *
 * A deployer is the name Hyperliquid's registry gives it and, for a registry entry, its address: nothing else is said
 * about it. `protocol` is the owner of the markets that have no deployer: it is listed, it is not a registry entry, so
 * it has no address and no delegation.
 *
 * Units: contracts are 24 h volume in CONTRACTS (never dollars); collateral is USDC locked by our own method; shares
 * are fractions (0.166 is 16.6 %).
 */

const nullableNumber = z.number().nullable();
const count = z.number().int().min(0);

/** Why a field of a row is null, by field name, as the codes of `HIP4_REASON`. A field that is not null never appears. */
export const hip4NullBecauseSchema = z.record(z.string(), z.string());
export type Hip4NullBecause = z.infer<typeof hip4NullBecauseSchema>;

/** A figure of a deployer and its share of the section's total (null when the total is unknown or 0). */
export const hip4ShareSchema = z.object({ deployer: z.string(), value: nullableNumber, share: nullableNumber });
export type Hip4Share = z.infer<typeof hip4ShareSchema>;

/** The shares of the four measures, as the pages draw them: each deployer's part of the section. */
export const hip4DeployerSharesSchema = z.object({
  markets: nullableNumber,
  outcomes: nullableNumber,
  contracts24h: nullableNumber,
  collateralUsdc: nullableNumber,
});
export type Hip4DeployerShares = z.infer<typeof hip4DeployerSharesSchema>;

/** One scale value really written on open outcomes, and what it means for a fee (Hyperliquid's rule: the user pays the base rate times `scale + max(scale, 1)`, the deployer receives the part `scale`). */
export const hip4FeeLadderRungSchema = z.object({
  scale: z.number(),
  /** Open outcomes that write it. */
  outcomes: count,
  /** Open markets that write it (a question applies one scale to all its outcomes). */
  markets: count,
  /** `scale + max(scale, 1)`: how many times the base rate a user pays. A multiple, never a percent: the base rate of outcome markets is not known. */
  userPaysMultiple: z.number(),
  /** `scale / (scale + max(scale, 1))`: the part of a fee the deployer receives (0.5 at scale 1). */
  deployerShare: z.number(),
});
export type Hip4FeeLadderRung = z.infer<typeof hip4FeeLadderRungSchema>;

/** The scales written on a set of open markets, and the markets and outcomes that write none. */
export const hip4FeeLadderSchema = z.object({
  /** One rung per scale value written, the lowest first. */
  ladder: z.array(hip4FeeLadderRungSchema),
  notWritten: z.object({ outcomes: count, markets: count }),
});
export type Hip4FeeLadder = z.infer<typeof hip4FeeLadderSchema>;

/**
 * The amounts of a deployer's fees. Always null in this version: they need the fills, which a later unit reads, and
 * the answer says so (`nullBecause`). They will come from the live fills the section counts by the deployer the
 * registry gives each fill's coin (a floor, with its coverage of the provider's daily fees), or from the provider's own
 * total per deployer once what that figure covers has been checked against it. Never worked out from a scale alone: the
 * base rate of outcome markets is not known.
 */
export const hip4FeeAmountsSchema = z.object({
  /** Fees paid on the deployer's markets, USDC. */
  feesPaidUsdc: nullableNumber,
  /** The part of those fees the deployer received, USDC, an estimate by the scale. */
  deployerEstimateUsdc: nullableNumber,
  /** Fills the amounts are made of. */
  fillsCounted: count.nullable(),
});
export type Hip4FeeAmounts = z.infer<typeof hip4FeeAmountsSchema>;

/** `glance` (DP1): the ribbon. All of it comes from the market list and the contexts. */
export const hip4DeployersGlanceSchema = z.object({
  registry: z.object({ entries: count, withOpenMarkets: count, withoutOpenMarkets: count }),
  /** `byDeployers` is every market a named deployer runs, `byProtocol` the protocol's own. */
  marketsOpen: z.object({ total: count, byDeployers: count, byProtocol: count }),
  outcomesOpen: z.object({ total: count, byProtocol: count }),
  /** Contracts traded in 24 h over the markets that have a context; null when none has. */
  contracts24h: nullableNumber,
  collateralUsdc: z.object({ value: nullableNumber, method: z.literal('ours') }),
  /** Distinct addresses holding a delegated permission, how many are delegated by more than one deployer, and how many equal a deployer's own address. Null when a registry entry's delegations are not known. */
  delegatedAddresses: z.object({ distinct: count, sharedAcrossDeployers: count, equalToADeployerAddress: count }).nullable(),
});
export type Hip4DeployersGlance = z.infer<typeof hip4DeployersGlanceSchema>;

/** One row of the table (DP2): a registry entry, then `protocol`, then any name that markets carry and the registry does not list. */
export const hip4DeployerTableRowSchema = hip4GroupSumsSchema.extend({
  deployer: z.string(),
  inRegistry: z.boolean(),
  /** The deployer's address; null for a name that is not a registry entry. */
  address: z.string().nullable(),
  /** USDC locked in the deployer's open markets (our method); null when no context gives it. */
  collateralUsdc: nullableNumber,
  /** The fee scales of its open outcomes; null when it has no open outcome. */
  feeScale: hip4FeeScaleSummarySchema.nullable(),
  /** Distinct addresses it delegated a permission to, and those holding all five permissions; null when not known. */
  delegates: count.nullable(),
  delegatesAll: count.nullable(),
  nullBecause: hip4NullBecauseSchema,
});
export type Hip4DeployerTableRow = z.infer<typeof hip4DeployerTableRowSchema>;

export const hip4DeployersTableSchema = z.object({ rows: z.array(hip4DeployerTableRowSchema) });
export type Hip4DeployersTable = z.infer<typeof hip4DeployersTableSchema>;

/** One measure split by deployer (DP3): the total, each deployer's part of it, and the largest part. */
export const hip4ShareMeasureSchema = z.object({
  total: nullableNumber,
  parts: z.array(hip4ShareSchema),
  /** The deployer with the largest part and its share; null when the total is unknown or 0. A tie goes to the first in the table's order. */
  largest: z.object({ deployer: z.string(), share: z.number() }).nullable(),
});
export type Hip4ShareMeasure = z.infer<typeof hip4ShareMeasureSchema>;

export const hip4DeployersSharesSchema = z.object({
  markets: hip4ShareMeasureSchema,
  outcomes: hip4ShareMeasureSchema,
  contracts24h: hip4ShareMeasureSchema,
  collateralUsdc: hip4ShareMeasureSchema,
});
export type Hip4DeployersShares = z.infer<typeof hip4DeployersSharesSchema>;

/**
 * One registry entry's delegations (DP4): who holds each permission. The count of holders is the length of each list.
 * Null where the delegations are not known.
 */
export const hip4DelegationsRowSchema = z.object({
  deployer: z.string(),
  address: z.string(),
  /** Permission name to the addresses that hold it (empty when nobody does). */
  holders: z.record(z.string(), z.array(z.string())).nullable(),
  /** Distinct addresses that hold at least one permission, and those that hold all five known ones. */
  distinct: count.nullable(),
  holdingAll: count.nullable(),
});
export type Hip4DelegationsRow = z.infer<typeof hip4DelegationsRowSchema>;

export const hip4DeployersDelegationsSchema = z.object({
  /** The permission columns, as Hyperliquid names them: the five known ones in the pages' order, then any other the registry lists. */
  permissions: z.array(z.string()),
  /** The registry entries only: `protocol` delegates nothing and is not one. */
  rows: z.array(hip4DelegationsRowSchema),
});
export type Hip4DeployersDelegations = z.infer<typeof hip4DeployersDelegationsSchema>;

/** One row of the fees block (DP5): the scales of a deployer's open outcomes and the amounts, which are null until the fills are read. */
export const hip4DeployerFeesRowSchema = hip4FeeAmountsSchema.extend({
  deployer: z.string(),
  inRegistry: z.boolean(),
  scale: hip4FeeScaleSummarySchema.nullable(),
  nullBecause: hip4NullBecauseSchema,
});
export type Hip4DeployerFeesRow = z.infer<typeof hip4DeployerFeesRowSchema>;

export const hip4DeployersFeesSchema = hip4FeeLadderSchema.extend({ rows: z.array(hip4DeployerFeesRowSchema) });
export type Hip4DeployersFees = z.infer<typeof hip4DeployersFeesSchema>;

export const hip4DeployersSchema = z.object({
  asOf: hip4AsOfSchema,
  glance: blockSchema(hip4DeployersGlanceSchema),
  table: blockSchema(hip4DeployersTableSchema),
  shares: blockSchema(hip4DeployersSharesSchema),
  delegations: blockSchema(hip4DeployersDelegationsSchema),
  fees: blockSchema(hip4DeployersFeesSchema),
  /** The results each deployer's markets have held: a later unit builds the settlement tracker they need. */
  held: blockSchema(z.never()),
});
export type Hip4Deployers = z.infer<typeof hip4DeployersSchema>;
