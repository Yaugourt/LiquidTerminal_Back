import { z } from 'zod';
import { scopeSchema, validatorRefSchema } from './shared';
import { addressSchema, nullableNumber, validatorsBlockSchema, validatorsPageSchema } from './status';

/** `GET /validators/stakers`. Units and rules: `status.ts`. An address is read "of the addresses read", a validator "of its stake". */

const topShare = z.object({ top: z.number().int(), hype: z.number(), share: nullableNumber });

export const stakersGlanceSchema = z.object({
  scope: scopeSchema,
  delegatedHype: z.number(),
  /** Delegated to active validators, of the active stake. */
  shareOfActive: nullableNumber,
  /** In staking, delegated to nobody. */
  undelegatedHype: z.number(),
  largest: z.object({ address: addressSchema, hype: z.number(), share: nullableNumber, validators: z.number().int() }).nullable(),
  /** Of what the addresses read delegate. */
  top: z.array(topShare),
});

export const tierKeySchema = z.enum(['diamond', 'platinum', 'gold', 'silver', 'bronze', 'wood']);
export const stakerRowSchema = z.object({
  /** Among the addresses read, by what they delegate today. */
  rank: z.number().int(),
  address: addressSchema,
  hype: z.number(),
  share: nullableNumber,
  cumulative: nullableNumber,
  validators: z.number().int(),
  /** Null: under the lowest tier. */
  tier: tierKeySchema.nullable(),
});

export const backingRowSchema = z.object({
  validator: validatorRefSchema,
  /** From the addresses read. */
  hype: z.number(),
  shareOfActive: nullableNumber,
  shareOfItsStake: nullableNumber,
  addresses: z.number().int(),
});

/** Thresholds and discounts: Hyperliquid documentation, strictly above. */
export const tierSchema = z.object({
  key: tierKeySchema,
  label: z.string(),
  aboveHype: z.number(),
  discount: z.number(),
  /** Of the addresses read. Null under Platinum: these are the largest addresses, so print "not counted" and give the reason in the note. */
  known: z.number().int().nullable(),
  /** Over every staker. Null while the list of all stakers is not there. */
  all: z.object({ addresses: z.number().int(), hype: z.number() }).nullable(),
});

/** Every staker, from the list a public explorer keeps, checked against the register. */
export const allStakersSchema = z.object({
  /** When the source wrote its list. */
  writtenAt: z.number().int(),
  /** Addresses with a delegation above 0. */
  stakers: z.number().int(),
  hype: z.number(),
  meanHype: z.number(),
  medianHype: z.number(),
  /** Sum of the list less the stake of the register, as a share of the register: under 0.5 % the list is used. */
  gapWithRegister: nullableNumber,
  underLowestTier: z.object({ addresses: z.number().int(), hype: z.number() }),
  top: z.array(topShare),
});

/** The addresses around the amount a tier asks for, on two widths that are equal: 10 % of that amount under it, and over it. */
export const nearTierSchema = z.object({
  key: tierKeySchema,
  label: z.string(),
  aboveHype: z.number(),
  /** The width on each side. */
  withinHype: z.number(),
  under: z.number().int(),
  /** Exactly the amount: not in the tier, which is strictly above. */
  exact: z.number().int(),
  over: z.number().int(),
});

/** Every staker by the HYPE it delegates. Counts of addresses: one person may hold several. */
export const stakerSizesSchema = z.object({
  writtenAt: z.number().int(),
  stakers: z.number().int(),
  /** Strictly over `fromHype`, up to `toHype` included (null: no bound). Ten equal steps for each power of ten: the amount of every tier is a bound, but for the 500,000. */
  steps: z.array(z.object({ fromHype: z.number(), toHype: z.number().nullable(), addresses: z.number().int(), hype: z.number() })),
  /** The largest tier first, like `tiers`. */
  near: z.array(nearTierSchema),
});

export const validatorsStakersSchema = z.object({
  page: validatorsPageSchema,
  glance: validatorsBlockSchema(stakersGlanceSchema),
  list: validatorsBlockSchema(z.object({ scope: scopeSchema, rows: z.array(stakerRowSchema) })),
  /** Every active validator, by what the addresses read delegate to it. */
  backing: validatorsBlockSchema(z.object({ scope: scopeSchema, active: z.number().int(), overHalf: z.number().int(), rows: z.array(backingRowSchema) })),
  tiers: validatorsBlockSchema(z.object({ rows: z.array(tierSchema) })),
  all: validatorsBlockSchema(allStakersSchema),
  sizes: validatorsBlockSchema(stakerSizesSchema),
});
export type ValidatorsStakers = z.infer<typeof validatorsStakersSchema>;
