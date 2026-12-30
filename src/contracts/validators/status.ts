import { z } from 'zod';

/**
 * What every block of the Validators section shares (`GET /validators/overview`, `/set`, `/stakers`, `/flows`, `/validator`).
 *
 * Units everywhere: HYPE for amounts (`hype`, `...Hype`), fractions for shares, rates, commissions and uptimes (0.05 is
 * 5 %), epoch milliseconds for times (`at`, `...At`, `from`, `to`). A figure that cannot be known is `null`, never 0, and a
 * machine code says why. Every date a page prints comes from these times.
 *
 * Rates are Hyperliquid's reward rates, net of commission, each with its window (24 hours, 7 days, 30 days): call them reward
 * rates, nothing else.
 */

/**
 * - `ok`: every input was read within its limit.
 * - `partial`: an input or a part of the figures is missing; `reasons` says which.
 * - `stale`: a figure comes from a last reading past its limit; `readAt` dates it. Wins over `partial`.
 * - `unavailable`: nothing to show; `data` is null.
 */
export const validatorsStatusSchema = z.enum(['ok', 'partial', 'stale', 'unavailable']);
export type ValidatorsStatus = z.infer<typeof validatorsStatusSchema>;

/** Machine codes of `reasons`, of every `...Reason` and of `notServed`. Plain strings on the wire: a later version adds codes. */
export const VALIDATORS_REASON = {
  /* An input is missing or old */
  /** A figure comes from a last reading kept, past its limit. */
  COPY_STALE: 'VALIDATORS_COPY_STALE',
  REGISTER_NO_DATA: 'VALIDATORS_REGISTER_NO_DATA',
  SUPPLY_NO_DATA: 'VALIDATORS_SUPPLY_NO_DATA',
  /** None of the 100 addresses has been read yet. */
  ADDRESSES_NO_DATA: 'VALIDATORS_ADDRESSES_NO_DATA',
  /** Some of the 100 addresses are not read yet: `scope.read` says how many are, nothing is added for the others. */
  ADDRESSES_INCOMPLETE: 'VALIDATORS_ADDRESSES_INCOMPLETE',
  /** The history of an address is longer than the 2,000 rows Hyperliquid answers: its first days are not in the window. */
  HISTORY_CUT: 'VALIDATORS_HISTORY_CUT',
  /** The withdrawals found in an address's history are not those its summary counts. */
  QUEUE_DISAGREES: 'VALIDATORS_QUEUE_DISAGREES',
  OWN_NO_DATA: 'VALIDATORS_OWN_NO_DATA',
  QUEUE_NO_DATA: 'VALIDATORS_QUEUE_NO_DATA',
  /** The list of all stakers could not be read. */
  RANKING_NO_DATA: 'VALIDATORS_RANKING_NO_DATA',
  /** The list of all stakers does not add up to the stake of the register. */
  RANKING_DISAGREES: 'VALIDATORS_RANKING_DISAGREES',
  /** No earlier day of the register is stored yet: Hyperliquid gives only the stake of the moment. */
  HISTORY_NOT_STARTED: 'VALIDATORS_HISTORY_NOT_STARTED',
  HISTORY_NO_DATA: 'VALIDATORS_HISTORY_NO_DATA',
  /** The days before our first reading of the register, written by hand, could not be read: the chart starts later than it could. */
  EARLIER_DAYS_NO_DATA: 'VALIDATORS_EARLIER_DAYS_NO_DATA',
  /** The daily record of the queue is switched off (`VALIDATORS_QUEUE_DAILY_ENABLED=false`): its history is not served. */
  QUEUE_HISTORY_OFF: 'VALIDATORS_QUEUE_HISTORY_OFF',

  /* A figure of one validator that does not exist */
  /** Jailed: it earns no reward and signs nothing. No rate, no uptime, no share of the active stake. */
  JAILED: 'VALIDATORS_JAILED',
  /** Outside the active group: same. */
  INACTIVE: 'VALIDATORS_INACTIVE',
  ZERO_COMMISSION: 'VALIDATORS_ZERO_COMMISSION',
  /** No commission line in the 30 days. */
  NO_COMMISSION_LINE: 'VALIDATORS_NO_COMMISSION_LINE',
  /** This validator is in the register but not in the stored day the change is measured from. */
  NOT_IN_EARLIER_REGISTER: 'VALIDATORS_NOT_IN_EARLIER_REGISTER',
  /** Its own words are withheld with its name. */
  WITHHELD: 'VALIDATORS_WITHHELD',
  /** No description, or one that only repeats the name. */
  NO_DESCRIPTION: 'VALIDATORS_NO_DESCRIPTION',

  /* `notServed`: figures no source gives */
  /** Nobody we read gives the delegations and undelegations of every address over 24 hours, 7 days or 30 days. */
  NO_ALL_ADDRESS_EVENTS: 'VALIDATORS_NO_ALL_ADDRESS_EVENTS',
  /** `delegations` is asked by staker, not by validator: the full list and number of delegators of a validator are not known. */
  NO_DELEGATOR_INDEX: 'VALIDATORS_NO_DELEGATOR_INDEX',
  /** The register is stored once a day: no hourly line, and a status change is dated to the day it was first seen. */
  DAILY_ONLY: 'VALIDATORS_DAILY_ONLY',
} as const;

const dataIsNullExactlyWhenUnavailable = (block: unknown): boolean => {
  const { status, data } = block as { status: ValidatorsStatus; data: unknown };
  return (status === 'unavailable') === (data === null);
};

/**
 * A block: one panel of a page. `readAt` is when its OLDEST input was read, `readTo` its newest: print one time, or both when
 * they differ, and write the date when it is not today's. Never the time the answer was built. A stored day of the register
 * is not in them: it has its own time in the data.
 */
export function validatorsBlockSchema<T extends z.ZodType>(data: T) {
  return z
    .object({
      status: validatorsStatusSchema,
      readAt: z.number().int().nullable(),
      readTo: z.number().int().nullable(),
      reasons: z.array(z.string()),
      data: data.nullable(),
    })
    .refine(dataIsNullExactlyWhenUnavailable, { message: 'data is null exactly when the block is unavailable' });
}
export interface ValidatorsBlock<T> {
  status: ValidatorsStatus;
  readAt: number | null;
  readTo: number | null;
  reasons: string[];
  data: T | null;
}

/** The state of the whole page, for the top bar and the signal of an old reading. */
export const validatorsPageSchema = z.object({
  oldestReadAt: z.number().int().nullable(),
  oldestBlock: z.string().nullable(),
  newestReadAt: z.number().int().nullable(),
  /** True: show the old-reading signal and name `staleBlocks`. */
  stale: z.boolean(),
  staleBlocks: z.array(z.string()),
  partialBlocks: z.array(z.string()),
  unavailableBlocks: z.array(z.string()),
  /** Figures of the mockup that no source gives, each with its code. Draw no panel for them. */
  notServed: z.array(z.object({ figure: z.string(), reason: z.string() })),
});
export type ValidatorsPage = z.infer<typeof validatorsPageSchema>;

export const nullableNumber = z.number().nullable();
export const addressSchema = z.string().regex(/^0x[0-9a-f]{40}$/);
