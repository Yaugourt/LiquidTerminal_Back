import { z } from 'zod';
import { concentrationSchema, perWindow, queueSchema, scopeSchema, statusChangeSchema, validatorRefSchema, validatorStatusSchema } from './shared';
import { nullableNumber, validatorsBlockSchema, validatorsPageSchema } from './status';

/** `GET /validators/overview`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`. */

export const countsSchema = z.object({ registered: z.number().int(), active: z.number().int(), jailed: z.number().int(), inactive: z.number().int() });

export const overviewGlanceSchema = z.object({
  stakedHype: z.number(),
  totalSupply: nullableNumber,
  shareOfSupply: nullableNumber,
  activeHype: z.number(),
  notActiveHype: z.number(),
  /** Of the active validators, weighted by stake. `beforeCommission`: each rate divided by one minus its commission. */
  rates: perWindow(z.object({ net: nullableNumber, beforeCommission: nullableNumber })),
  medianCommission: nullableNumber,
  counts: countsSchema,
});

export const largestValidatorSchema = z.object({
  rank: z.number().int(),
  validator: validatorRefSchema,
  hype: z.number(),
  /** Of the active stake. */
  share: z.number(),
  cumulative: z.number(),
  commission: z.number(),
});

/** A validator outside the active group: its commission is "as registered", it has no share and no rate. */
export const outsideValidatorSchema = z.object({ rank: z.number().int(), validator: validatorRefSchema, status: validatorStatusSchema, hype: z.number(), commission: z.number() });

/** The stake of every validator together, one point a stored day (the first reading after 00:00 UTC). */
export const stakeHistorySchema = z.object({
  /** The first stored reading. Nothing earlier exists. */
  since: z.number().int(),
  points: z.array(z.object({ at: z.number().int(), hype: z.number(), activeHype: z.number(), active: z.number().int(), jailed: z.number().int(), inactive: z.number().int() })),
  /** Newest first. */
  statusChanges: z.array(statusChangeSchema),
});

/** Two registers compared, not a journal of what happened between them. */
export const groupChangesSchema = z.object({
  from: z.number().int(),
  to: z.number().int(),
  entered: z.array(validatorRefSchema),
  left: z.array(validatorRefSchema),
});

export const validatorsOverviewSchema = z.object({
  page: validatorsPageSchema,
  glance: validatorsBlockSchema(overviewGlanceSchema),
  /** The ten largest active validators. */
  largest: validatorsBlockSchema(z.object({ rows: z.array(largestValidatorSchema) })),
  concentration: validatorsBlockSchema(concentrationSchema),
  /** What the largest stakers delegate and what they are taking out. */
  known: validatorsBlockSchema(z.object({ scope: scopeSchema, activeHype: z.number(), shareOfActive: nullableNumber, waitingHype: z.number(), waitingAddresses: z.number().int() })),
  /** The same queue over every address, from the list a public explorer keeps. */
  queue: validatorsBlockSchema(queueSchema.pick({ asOf: true, hype: true, withdrawals: true, addresses: true, next24h: true })),
  outside: validatorsBlockSchema(z.object({ rows: z.array(outsideValidatorSchema) })),
  changes: validatorsBlockSchema(groupChangesSchema),
  history: validatorsBlockSchema(stakeHistorySchema),
});
export type ValidatorsOverview = z.infer<typeof validatorsOverviewSchema>;
