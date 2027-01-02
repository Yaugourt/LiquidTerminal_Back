import { z } from 'zod';
import { HISTORY_DAYS } from '../../constants/validators';
import { validatorsBlockSchema, type ValidatorsBlock } from './status';

/**
 * `GET /validators/queue/history`, in the `{ success: true, data }` envelope: ONE block. Units and rules: `status.ts`. It takes
 * no parameter.
 *
 * The HYPE waiting to leave staking, as the daily record kept it (`validator_queue_day`): the first reading of each UTC day,
 * from the list of every address. A day without a reading is absent, never a zero. No past before the record started.
 * `readAt` and `readTo` of the block are when the table was read; each day has the time of its own reading.
 *
 * `unavailable`: `VALIDATORS_QUEUE_HISTORY_OFF` (the record is switched off) or `VALIDATORS_HISTORY_NO_DATA` (the table cannot
 * be read). `stale` with `VALIDATORS_COPY_STALE`: the table has not been read again for an hour. Nothing kept yet is `ok`,
 * with `since` null and no day.
 */

const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const count = z.number().int();

export const queueHistoryDaySchema = z.strictObject({
  day: daySchema,
  queuedHype: z.number(),
  withdrawals: count,
  addresses: count,
  /** The part released within 24 hours of the reading. */
  next24hHype: z.number(),
  readAt: count,
});
export type QueueHistoryDay = z.infer<typeof queueHistoryDaySchema>;

export const validatorsQueueHistoryDataSchema = z.strictObject({
  /** The first day of `days`; null when nothing is kept yet. */
  since: daySchema.nullable(),
  /** Oldest first, one a UTC day. */
  days: z.array(queueHistoryDaySchema).max(HISTORY_DAYS),
});
export type ValidatorsQueueHistoryData = z.infer<typeof validatorsQueueHistoryDataSchema>;

export const validatorsQueueHistorySchema = validatorsBlockSchema(validatorsQueueHistoryDataSchema).strict();
export type ValidatorsQueueHistory = ValidatorsBlock<ValidatorsQueueHistoryData>;
