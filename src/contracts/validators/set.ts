import { z } from 'zod';
import { countsSchema } from './overview';
import { concentrationSchema, perWindow, validatorRefSchema, validatorStatusSchema } from './shared';
import { addressSchema, nullableNumber, validatorsBlockSchema, validatorsPageSchema } from './status';

/** `GET /validators/set`: the register, every validator in one answer (sort and filter in the page). Units and rules: `status.ts`. */

export const setGlanceSchema = z.object({
  counts: countsSchema,
  /** Of the active validators, like everything below. */
  activeHype: z.number(),
  largestHype: nullableNumber,
  medianHype: nullableNumber,
  smallestHype: nullableNumber,
  commission: z.object({ median: nullableNumber, weighted: nullableNumber, lowest: nullableNumber, highest: nullableNumber }),
  rates: perWindow(z.object({ net: nullableNumber, beforeCommission: nullableNumber, lowest: nullableNumber, highest: nullableNumber })),
  uptime: perWindow(z.object({ under100: z.number().int(), lowest: nullableNumber })),
});

export const setRowSchema = z.object({
  /** By stake, over every registered validator. */
  rank: z.number().int(),
  validator: validatorRefSchema,
  signer: addressSchema,
  status: validatorStatusSchema,
  /**
   * Why `share`, `cumulative`, `rates` and `uptime` are null: `VALIDATORS_JAILED` or `VALIDATORS_INACTIVE`. Write it once, at
   * the foot of the table, not on every row. Null on an active validator.
   */
  noRateReason: z.string().nullable(),
  hype: z.number(),
  /** Of the active stake. */
  share: nullableNumber,
  cumulative: nullableNumber,
  /** Outside the active group: "as registered". */
  commission: z.number(),
  rates: perWindow(z.number()).nullable(),
  uptime: perWindow(z.number()).nullable(),
  /** What the validator address delegates to itself: 0 is a read zero. Null: not read yet. */
  ownHype: nullableNumber,
  /** Key of its name group (`concentration.groups`). */
  group: z.string().nullable(),
});

export const commissionClassSchema = z.object({
  key: z.enum(['zero', 'over0to2', 'over2to3', 'over3to5', 'over5']),
  validators: z.number().int(),
  hype: z.number(),
  /** Net reward rate of the class, per window. Null when the class is empty: do not draw it. */
  rates: perWindow(z.object({ lowest: z.number(), highest: z.number() })).nullable(),
});

export const validatorsSetSchema = z.object({
  page: validatorsPageSchema,
  glance: validatorsBlockSchema(setGlanceSchema),
  concentration: validatorsBlockSchema(concentrationSchema),
  table: validatorsBlockSchema(z.object({ rows: z.array(setRowSchema) })),
  /** Active validators only: a jailed one is in no class. */
  commissions: validatorsBlockSchema(z.object({ classes: z.array(commissionClassSchema) })),
});
export type ValidatorsSet = z.infer<typeof validatorsSetSchema>;
