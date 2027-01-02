import { z } from 'zod';
import { perWindow, queueSchema, scopeSchema, stakeEventSchema, validatorRefSchema } from './shared';
import { addressSchema, nullableNumber, validatorsBlockSchema, validatorsPageSchema } from './status';

/** `GET /validators/flows`. Units and rules: `status.ts`; what a move is: `stakeEventSchema`. */

/** Every staker, rewards included: the stake of each validator now less the one of a stored day. Not a net flow. */
export const stakeChangeSchema = z.object({
  from: z.number().int(),
  to: z.number().int(),
  changeHype: z.number(),
  rose: z.number().int(),
  fell: z.number().int(),
  unchanged: z.number().int(),
  /** The largest change first. `before` or `after` is null when the validator is not in that register; it counts as 0. */
  rows: z.array(z.object({ validator: validatorRefSchema, changeHype: z.number(), beforeHype: nullableNumber, afterHype: nullableNumber })),
});

const side = z.object({
  /** Moves left out: this is stake that came in or went out. */
  hype: z.number(),
  /** Moves included. */
  inAllHype: z.number(),
  addresses: z.number().int(),
});
export const flowWindowSchema = z.object({
  from: z.number().int(),
  to: z.number().int(),
  delegated: side,
  undelegated: side,
  moved: z.object({ hype: z.number(), moves: z.number().int(), addresses: z.number().int() }),
  /** `delegated.hype` less `undelegated.hype`. */
  netHype: z.number(),
  /** Addresses whose history does not reach `from`: their first days are missing here. 0: the window is whole. */
  cutAddresses: z.number().int(),
  step: z.enum(['hour', 'day']),
  /** UTC hours or days, none missing; the first and the last are partial. Moves are in `moved` only. */
  buckets: z.array(z.object({ at: z.number().int(), delegatedHype: z.number(), undelegatedHype: z.number(), movedHype: z.number(), partial: z.boolean() })),
});
export type FlowWindow = z.infer<typeof flowWindowSchema>;

export const validatorsFlowsSchema = z.object({
  page: validatorsPageSchema,
  change: validatorsBlockSchema(stakeChangeSchema),
  windows: validatorsBlockSchema(z.object({ scope: scopeSchema, windows: perWindow(flowWindowSchema) })),
  /** Withdrawals of the addresses read. */
  queue: validatorsBlockSchema(queueSchema.extend({ scope: scopeSchema })),
  /** Withdrawals of every address, from the list a public explorer keeps. */
  queueAll: validatorsBlockSchema(queueSchema),
  events: validatorsBlockSchema(
    z.object({
      scope: scopeSchema,
      /** Bounds of the 30 days; the 24 hours and 7 days start at `windows.day.from` and `windows.week.from`. */
      from: z.number().int(),
      to: z.number().int(),
      total: z.number().int(),
      /** The address with the most events, and how many. */
      busiest: z.object({ address: addressSchema, events: z.number().int() }).nullable(),
      /** The largest first. `rows.length < total`: the smallest are not sent. */
      rows: z.array(stakeEventSchema),
      /** The validators the rows name. */
      validators: z.array(validatorRefSchema),
    })
  ),
});
export type ValidatorsFlows = z.infer<typeof validatorsFlowsSchema>;
