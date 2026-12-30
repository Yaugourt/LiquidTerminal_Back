import { z } from 'zod';
import { FLOWS_HISTORY_DAYS, FLOWS_HISTORY_HOURS } from '../../constants/stable';
import { count, daySchema, stableBlockSchema, type StableBlock } from './status';

/**
 * `GET /stablecoins/flows/history`, in the `{ success: true, data }` envelope: ONE block. Units and rules: `status.ts`; what
 * in and out are: `flows.ts`. It takes no parameter.
 *
 * What the hourly record kept of the HyperEVM route of USDC (`stable_flow_hourly`): whole UTC hours only. An hour that was
 * not read has no row: it is absent, never a zero. No past before the record started. `readAt` and `readTo` are when the
 * table was read, not when the hours were.
 *
 * `unavailable`: `STABLE_FLOWS_HISTORY_OFF` (the record is switched off) or `STABLE_FLOWS_NO_DATA` (the table cannot be read).
 * `stale` with `STABLE_COPY_STALE`: the table has not been read again for an hour. Nothing kept yet is `ok`, with `since`
 * null and both lists empty.
 */

/** The net is in less out: negative when more left than entered. `linkedUsd` is the part of `inUsd` credited to the linked contract. */
const sums = { inUsd: z.number(), outUsd: z.number(), netUsd: z.number(), linkedUsd: z.number() };

export const stableFlowsHistoryDaySchema = z.strictObject({
  /** UTC day. */
  day: daySchema,
  /** How many of its 24 hours are kept: under 24, the sums are of part of the day (the running day always is). */
  hours: count.min(1).max(24),
  ...sums,
  credits: count,
  sends: count,
});
export type StableFlowsHistoryDay = z.infer<typeof stableFlowsHistoryDaySchema>;

export const stableFlowsHistoryDataSchema = z.strictObject({
  /** The first day of `days`; null when nothing is kept yet. */
  since: daySchema.nullable(),
  /** The hours behind `days`: the sum of their `hours`. */
  keptHours: count,
  /** Oldest first, the running UTC day included; a day without one kept hour is absent. */
  days: z.array(stableFlowsHistoryDaySchema).max(FLOWS_HISTORY_DAYS),
  /** The kept hours among the last 168 whole hours, oldest first; `at` is the start of the hour. */
  hours: z.array(z.strictObject({ at: z.number().int(), ...sums })).max(FLOWS_HISTORY_HOURS),
});
export type StableFlowsHistoryData = z.infer<typeof stableFlowsHistoryDataSchema>;

export const stableFlowsHistorySchema = stableBlockSchema(stableFlowsHistoryDataSchema).strict();
export type StableFlowsHistory = StableBlock<StableFlowsHistoryData>;
