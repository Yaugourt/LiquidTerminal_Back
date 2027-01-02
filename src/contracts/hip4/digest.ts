import { z } from 'zod';

/**
 * Contract of the HIP-4 digest: what the section knows of its markets at one moment, worked out once from the market
 * list copy and the outcome contexts (`src/services/hip4/hip4.digest.ts`). Every route of the section is a view of it.
 * The Zod schemas are the source of truth, the types are inferred from them.
 *
 * Units: a volume is in CONTRACTS (`dayBaseVlm`), never dollars; collateral is USDC locked, our method; shares are
 * fractions (0.166 is 16.6 %); times are epoch milliseconds. Absence is `null` with a reason on the block that carries
 * it, never 0; a true zero (an untraded market has 0 contracts) stays 0.
 */

const nullableNumber = z.number().nullable();
const count = z.number().int().min(0);

/** When each input of an answer's figures was read, epoch ms; null when the answer was made without it. The same on every route of the section. */
export const hip4AsOfSchema = z.object({ marketsAt: z.number().int().nullable(), contextsAt: z.number().int().nullable(), templatesAt: z.number().int().nullable() });
export type Hip4AsOf = z.infer<typeof hip4AsOfSchema>;

/** What a market is about, from the name of its template (`template:sports...`): `other` is a template or a label this version does not know. */
export const hip4CategorySchema = z.enum(['sports', 'price', 'economy', 'recurring', 'other']);
export type Hip4Category = z.infer<typeof hip4CategorySchema>;

/** The key of a description a closing time was read from. Never `resolutionDeadline`: that is the limit to settle, not a closing time. */
export const hip4CloseKeySchema = z.enum(['time', 'scheduledStart', 'scheduledDecision', 'expiry', 'decisionDeadline']);
export type Hip4CloseKey = z.infer<typeof hip4CloseKeySchema>;

/**
 * One market: a question, or an outcome that no question lists. The named and fallback outcomes of a question are
 * never a row of their own (they are counted in `outcomeCount`).
 */
export const hip4MarketRowSchema = z.object({
  kind: z.enum(['question', 'outcome']),
  /** A question's id, or an isolated outcome's id: two namespaces, the `kind` says which. */
  id: count,
  /** The title Hyperliquid renders from the market's template, rendered here; the market's own name or its number when no template renders it. Data, verbatim: never repeated in our own text. */
  title: z.string(),
  category: hip4CategorySchema,
  /** The registry name of the deployer, or `protocol`. Resolved from the registry, never from a fill's `venue`. */
  deployer: z.string(),
  /** Outcomes the market holds, the fallback of a question included. */
  outcomeCount: count,
  /** 24 h volume, contracts: the sum over its outcomes of the context's `dayBaseVlm` of side 0. Null when a context is missing. */
  contracts24h: nullableNumber,
  /** USDC locked in the market, by method R4 (`collateralOf`). Null when a context is missing. */
  collateralUsdc: nullableNumber,
  /** Closing time, epoch ms, and the key it was read from; both null when no key says it (`closesKey` null). */
  closesAt: z.number().int().nullable(),
  closesKey: hip4CloseKeySchema.nullable(),
  /** The deployer's fee scale of the market (a question applies one scale to all its outcomes); null when none is set. */
  feeScale: nullableNumber,
});
export type Hip4MarketRow = z.infer<typeof hip4MarketRowSchema>;

/** The sums every grouping of markets (a category, a deployer, all of them) carries. */
export const hip4GroupSumsSchema = z.object({
  marketsOpen: count,
  outcomesOpen: count,
  /** Contracts over the markets that have a context; null when none has. */
  contracts24h: nullableNumber,
  /** The group's contracts over all markets' contracts; null when the total is unknown or 0. */
  shareOfContracts: nullableNumber,
});
export type Hip4GroupSums = z.infer<typeof hip4GroupSumsSchema>;

export const hip4CategoryRowSchema = hip4GroupSumsSchema.extend({ category: hip4CategorySchema });
export type Hip4CategoryRow = z.infer<typeof hip4CategoryRowSchema>;

/** The fee scales of a deployer's open outcomes. */
export const hip4FeeScaleSummarySchema = z.object({
  /** The lowest and the highest scale set; both null when none of the deployer's open outcomes has one. */
  min: z.number().nullable(),
  max: z.number().nullable(),
  /** Outcomes whose scale is exactly 1. */
  atOne: count,
  /** Outcomes with no scale set (a market not deployed from a template, or an old one). */
  absent: count,
});
export type Hip4FeeScaleSummary = z.infer<typeof hip4FeeScaleSummarySchema>;

export const hip4DeployerRowSchema = hip4GroupSumsSchema.extend({
  /** The registry name, or `protocol`. */
  deployer: z.string(),
  /** True for an entry of Hyperliquid's registry; false for `protocol` (not a registry entry) and for a name that markets carry but the registry does not list. */
  inRegistry: z.boolean(),
  /** Null when the deployer has no open outcome at all (a registry entry with no open market). */
  feeScale: hip4FeeScaleSummarySchema.nullable(),
});
export type Hip4DeployerRow = z.infer<typeof hip4DeployerRowSchema>;

/** The totals of the section at one moment. */
export const hip4TotalsSchema = z.object({
  marketsOpen: count,
  questions: count,
  isolated: count,
  outcomesOpen: count,
  /** Contracts over the markets that have a context; null when none has. */
  contracts24h: nullableNumber,
  /** Markets without a context: their contracts and collateral are null and the totals leave them out. */
  marketsWithoutContext: count,
  /** USDC locked over the markets that have the supplies of all their sides; null when none has. */
  collateralUsdc: nullableNumber,
});
export type Hip4Totals = z.infer<typeof hip4TotalsSchema>;
