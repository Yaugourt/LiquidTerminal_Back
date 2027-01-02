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

/**
 * The stake of every validator together, one point a stored day (the first reading after 00:00 UTC). A day before the first
 * one can come from the provider's history, written once by hand (its last reading of the day): it has no status, so no count
 * by status and no active stake.
 */
export const stakeHistorySchema = z.object({
  /** The first stored reading. */
  since: z.number().int(),
  /** How many of the points were written by hand from the provider's history. */
  backfilled: z.number().int(),
  points: z.array(z.object({ at: z.number().int(), hype: z.number(), activeHype: nullableNumber, active: z.number().int().nullable(), jailed: z.number().int().nullable(), inactive: z.number().int().nullable() })),
  /** Newest first. */
  statusChanges: z.array(statusChangeSchema),
});

/**
 * How concentrated the stake was, one point a stored day, over every registered validator whatever its status. The block
 * `concentration` is of today and over the active stake: the two can differ by the stake of the jailed and inactive ones.
 */
export const concentrationByDaySchema = z.object({
  since: z.number().int(),
  backfilled: z.number().int(),
  /** By registered name today, not by operator. */
  group: z.string(),
  points: z.array(
    z.object({
      at: z.number().int(),
      /** Written by hand from the provider's history: such days can be further apart than one day. */
      backfilled: z.boolean(),
      hype: z.number(),
      validators: z.number().int(),
      /** The fewest validators that hold strictly more than a third. */
      third: z.number().int().nullable(),
      groupShare: nullableNumber,
      groupValidators: z.number().int(),
      /** Validators of that day that are no longer registered: their name is not known, so they count in the total only. */
      left: z.number().int(),
    })
  ),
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
  concentrationByDay: validatorsBlockSchema(concentrationByDaySchema),
});
export type ValidatorsOverview = z.infer<typeof validatorsOverviewSchema>;
