import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { hip4AsOfSchema, hip4FeeScaleSummarySchema, hip4GroupSumsSchema } from './digest';
import { hip4DeployerSharesSchema, hip4FeeAmountsSchema, hip4FeeLadderSchema, hip4NullBecauseSchema } from './deployers';
import { hip4OverviewMarketSchema } from './overview';
import { hip4PriceSchema } from './price';

/**
 * What `GET /hip4/deployers/:venue` answers inside the standard `{ success: true, data }` envelope: the page of one
 * deployer. Units, the envelope of a block and the meaning of absence are those of the Deployers tab (`deployers.ts`):
 * `data` is null exactly when `status` is `unavailable`, absence is `null` with a reason, a true zero stays 0. A
 * registry entry that runs no open market answers with real zeros; `protocol` answers with a null address and the
 * reason `HIP4_NOT_A_REGISTRY_ENTRY`.
 */

/** `head` (DE1): the identity and the ribbon of the page, each figure with its share of the section. */
export const hip4DeployerHeadSchema = hip4GroupSumsSchema.extend({
  /** The name in the registry's spelling, or `protocol`. */
  deployer: z.string(),
  inRegistry: z.boolean(),
  address: z.string().nullable(),
  questions: z.number().int().min(0),
  isolated: z.number().int().min(0),
  collateralUsdc: z.number().nullable(),
  /** Each figure over the section's total of it. */
  shares: hip4DeployerSharesSchema,
  feeScale: hip4FeeScaleSummarySchema.nullable(),
  delegates: z.number().int().min(0).nullable(),
  delegatesAll: z.number().int().min(0).nullable(),
  nullBecause: hip4NullBecauseSchema,
});
export type Hip4DeployerHead = z.infer<typeof hip4DeployerHeadSchema>;

/** `markets` (DE2): the deployer's open markets, the ones with the most contracts first. */
export const hip4DeployerMarketsSchema = z.object({
  /** Every open market of the deployer; `rows` holds at most `bound` of them. A deployer with none answers `total: 0` and no row. */
  total: z.number().int().min(0),
  bound: z.number().int().min(1),
  rows: z.array(hip4OverviewMarketSchema.extend({ price: hip4PriceSchema })),
});
export type Hip4DeployerMarkets = z.infer<typeof hip4DeployerMarketsSchema>;

/** `delegations` (DE4): the addresses the deployer delegated to, as one row per address and as one list per permission. */
export const hip4DeployerDelegationsSchema = z.object({
  /** The permission columns: the five known ones in the pages' order, then any other the deployer lists. */
  permissions: z.array(z.string()),
  /** One row per address: which permissions it holds. */
  addresses: z.array(z.object({ address: z.string(), permissions: z.record(z.string(), z.boolean()) })),
  /** One list per permission: who holds it (empty when nobody does). */
  byPermission: z.array(z.object({ permission: z.string(), holders: z.array(z.string()) })),
});
export type Hip4DeployerDelegations = z.infer<typeof hip4DeployerDelegationsSchema>;

/** `fees` (DE5): the scales written on the deployer's open outcomes and the split of a fee they mean; the amounts are null until the fills are read. */
export const hip4DeployerFeesSchema = hip4FeeLadderSchema.extend(hip4FeeAmountsSchema.shape).extend({
  scale: hip4FeeScaleSummarySchema.nullable(),
  nullBecause: hip4NullBecauseSchema,
});
export type Hip4DeployerFees = z.infer<typeof hip4DeployerFeesSchema>;

export const hip4DeployerPageSchema = z.object({
  /** The deployer the page is about, in the registry's spelling (the request may have written it in another case). */
  deployer: z.string(),
  asOf: hip4AsOfSchema,
  head: blockSchema(hip4DeployerHeadSchema),
  markets: blockSchema(hip4DeployerMarketsSchema),
  delegations: blockSchema(hip4DeployerDelegationsSchema),
  fees: blockSchema(hip4DeployerFeesSchema),
  /** The results the deployer's markets have held: a later unit builds the settlement tracker they need. */
  settlements: blockSchema(z.never()),
});
export type Hip4DeployerPage = z.infer<typeof hip4DeployerPageSchema>;
