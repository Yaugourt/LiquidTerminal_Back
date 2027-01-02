import { z } from 'zod';
import { addressSchema, nullableNumber } from './status';

/** The pieces more than one page of the Validators section uses: the same figure has the same name and the same rule everywhere. */

/** `jailed` wins over `inactive`. Only `active` validators have a share, a rate and an uptime. */
export const validatorStatusSchema = z.enum(['active', 'jailed', 'inactive']);
export type ValidatorStatus = z.infer<typeof validatorStatusSchema>;

/**
 * A validator as a page names it. `withheld`: print "Name withheld" and the short address (`name` is null). `name` null and
 * `withheld` false: it is not in the register any more, print the short address. A name is the text its operator registered.
 */
export const validatorRefSchema = z.object({ address: addressSchema, name: z.string().nullable(), withheld: z.boolean() });
export type ValidatorRef = z.infer<typeof validatorRefSchema>;

export const perWindow = <T extends z.ZodType>(value: T) => z.object({ day: value, week: value, month: value });

/** The active validators, the largest first, against the active stake. */
export const concentrationSchema = z.object({
  /** The fewest validators that hold strictly more than a third, half and two thirds, and the share they reach. */
  thresholds: z.array(z.object({ over: z.enum(['third', 'half', 'twoThirds']), validators: z.number().int(), share: z.number() })),
  topTen: z.object({ hype: z.number(), share: nullableNumber }),
  others: z.object({ validators: z.number().int(), hype: z.number(), share: nullableNumber }),
  /** By registered name, not by operator. Active validators only. */
  groups: z.array(z.object({ key: z.string(), label: z.string(), validators: z.number().int(), hype: z.number(), share: nullableNumber })),
  outsideGroups: z.object({ validators: z.number().int(), hype: z.number(), share: nullableNumber }),
});
export type Concentration = z.infer<typeof concentrationSchema>;

/**
 * Which addresses the figures of a block cover: the largest stakers at `listedAt`, read one by one. Print the date of
 * `listedAt`. An address that became large after it is not among them.
 */
export const scopeSchema = z.object({
  /** How many of them were read: under `addresses`, the figures cover only those (`VALIDATORS_ADDRESSES_INCOMPLETE`). */
  read: z.number().int(),
  addresses: z.number().int(),
  listedAt: z.number().int(),
});
export type Scope = z.infer<typeof scopeSchema>;

/** HYPE on its way out of staking: 7 days from the request to the release. */
export const queueSchema = z.object({
  /** The figures are of this time: a withdrawal released before it is not waiting. */
  asOf: z.number().int(),
  hype: z.number(),
  withdrawals: z.number().int(),
  addresses: z.number().int(),
  next24h: z.object({ hype: z.number(), withdrawals: z.number().int() }),
  released7d: z.object({ hype: z.number(), withdrawals: z.number().int() }),
  /** Eight UTC days from the one of `asOf`; the first and the last are partial. A zero is a read zero. */
  days: z.array(z.object({ at: z.number().int(), hype: z.number(), withdrawals: z.number().int(), partial: z.boolean() })),
  /** The largest first. `rows.length < withdrawals`: the rest is not sent. */
  rows: z.array(z.object({ address: addressSchema, hype: z.number(), startedAt: z.number().int(), releaseAt: z.number().int() })),
});
export type Queue = z.infer<typeof queueSchema>;

/**
 * One event of the addresses read. `moved`: an undelegation followed within 24 hours by a delegation of the same address to
 * ANOTHER validator, matched oldest first, by amount: one row, "from A to B". It is inferred, and it is never new stake. What
 * is left of an event that moved only in part is its own row, with `rest: true`.
 */
export const stakeEventSchema = z.object({
  /** When it happened; a move is dated by its delegation. */
  at: z.number().int(),
  kind: z.enum(['delegated', 'undelegated', 'moved']),
  address: addressSchema,
  hype: z.number(),
  /** The validator left; null on `delegated`. */
  from: addressSchema.nullable(),
  /** The validator joined; null on `undelegated`. */
  to: addressSchema.nullable(),
  /** The undelegation of a move; null on the others. */
  startedAt: z.number().int().nullable(),
  rest: z.boolean(),
});
export type StakeEvent = z.infer<typeof stakeEventSchema>;

/** One stored day of the register. */
export const statusChangeSchema = z.object({
  validator: validatorRefSchema,
  /** The two stored readings it happened between. */
  after: z.number().int(),
  seenAt: z.number().int(),
  /** Null: not in the register. */
  from: validatorStatusSchema.nullable(),
  to: validatorStatusSchema.nullable(),
});
export type StatusChange = z.infer<typeof statusChangeSchema>;
