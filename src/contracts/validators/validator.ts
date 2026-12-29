import { z } from 'zod';
import { perWindow, scopeSchema, stakeEventSchema, validatorRefSchema, validatorStatusSchema } from './shared';
import { addressSchema, nullableNumber, validatorsBlockSchema, validatorsPageSchema } from './status';

/**
 * `GET /validators/validator?address=0x..`, in the `{ success: true, data }` envelope. No address: the largest validator. A
 * text that is not an address is a 400, an address the register does not have a 404 `VALIDATORS_VALIDATOR_UNKNOWN`: neither
 * reads anything. The address of a signer answers with its validator.
 */

export const validatorIdentitySchema = z.object({
  validator: validatorRefSchema,
  signer: addressSchema,
  status: validatorStatusSchema,
  /** `signer`: the address asked is the signer's. Say so, and give `validator.address` as the canonical address. */
  askedAs: z.enum(['validator', 'signer', 'default']),
});

export const validatorGlanceSchema = z.object({
  hype: z.number(),
  rank: z.number().int(),
  registered: z.number().int(),
  /** Since a stored day of the register, rewards included. Not a net flow. */
  change: z.object({ from: z.number().int(), hype: z.number() }).nullable(),
  changeReason: z.string().nullable(),
  /** Why `share`, `cumulative`, `rates` and `uptime` are null (`VALIDATORS_JAILED`, `VALIDATORS_INACTIVE`). */
  noRateReason: z.string().nullable(),
  share: nullableNumber,
  /** With those ranked above. */
  cumulative: nullableNumber,
  /** Its stake less that of the last active validator, and the rank of that one. */
  againstLastActive: z.object({ hype: z.number(), rank: z.number().int() }).nullable(),
  /** Outside the active group: "as registered". */
  commission: z.number(),
  /** Less the median of the active validators, as a fraction (0.01 is one point). */
  againstMedian: nullableNumber,
  /** Its commission lines of the 30 days before the read; one line a day. */
  commissionEarned: z.object({ hype: z.number(), lines: z.number().int(), from: z.number().int(), to: z.number().int(), readAt: z.number().int() }).nullable(),
  commissionEarnedReason: z.string().nullable(),
  rates: perWindow(z.object({ net: z.number(), beforeCommission: nullableNumber })).nullable(),
  uptime: perWindow(z.number()).nullable(),
});

export const validatorOwnSchema = z.object({
  hype: z.number(),
  shareOfItsStake: nullableNumber,
  /** Hyperliquid documentation. */
  minimumHype: z.number(),
  againstMinimum: z.number(),
  lockDays: z.number().int(),
});

export const validatorAboutSchema = z.object({
  /**
   * Written by the validator, not checked. Plain text, never a link: every web address and domain name reads "[link]". Null
   * when there is none or when it only repeats the name (`descriptionReason`).
   */
  description: z.string().nullable(),
  descriptionReason: z.string().nullable(),
  descriptionCut: z.boolean(),
  linksRemoved: z.number().int(),
  /** By registered name, not by operator. */
  group: z.object({ label: z.string(), validators: z.number().int(), share: nullableNumber }).nullable(),
});

export const knownDelegatorsSchema = z.object({
  scope: scopeSchema,
  /** 0 with no row: none of the addresses read delegates to it. Other addresses may. */
  hype: z.number(),
  shareOfItsStake: nullableNumber,
  rows: z.array(
    z.object({
      /** Among the addresses read. */
      rank: z.number().int(),
      address: addressSchema,
      hype: z.number(),
      shareOfItsStake: nullableNumber,
      /** Of all that address delegates. */
      shareOfTheirs: nullableNumber,
    })
  ),
});

/** Write under "Delegated less undelegated": "30 days, <scope.read> addresses, moves included". It is not the change of all its stake. */
export const validatorEventsSchema = z.object({
  scope: scopeSchema,
  from: z.number().int(),
  to: z.number().int(),
  cutAddresses: z.number().int(),
  /** Moves included: `movedHype` is the part that came from, or went to, another validator. */
  delegated: z.object({ hype: z.number(), movedHype: z.number(), events: z.number().int() }),
  undelegated: z.object({ hype: z.number(), movedHype: z.number(), events: z.number().int() }),
  /** Null unless both sides have an event. */
  delegatedLessUndelegated: nullableNumber,
  total: z.number().int(),
  rows: z.array(stakeEventSchema),
  validators: z.array(validatorRefSchema),
});

export const validatorHistorySchema = z.object({
  since: z.number().int(),
  /** Null status and commission: a day written by hand from the provider's history, which gives neither. */
  points: z.array(z.object({ at: z.number().int(), hype: z.number(), status: validatorStatusSchema.nullable(), commission: nullableNumber })),
});

export const validatorPageSchema = z.object({
  page: validatorsPageSchema,
  identity: validatorsBlockSchema(validatorIdentitySchema),
  glance: validatorsBlockSchema(validatorGlanceSchema),
  own: validatorsBlockSchema(validatorOwnSchema),
  /** `unavailable` with `VALIDATORS_WITHHELD` when the name is withheld: do not draw it. */
  about: validatorsBlockSchema(validatorAboutSchema),
  delegators: validatorsBlockSchema(knownDelegatorsSchema),
  events: validatorsBlockSchema(validatorEventsSchema),
  history: validatorsBlockSchema(validatorHistorySchema),
});
export type ValidatorPage = z.infer<typeof validatorPageSchema>;
