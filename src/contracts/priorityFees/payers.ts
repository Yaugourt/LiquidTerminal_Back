import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * `GET /priority-fees/payers/daily`: per closed UTC day, how much of the order priority the largest payers paid, and how
 * many of the day's payers were new. An address is not a person: one trader can use many.
 *
 * Only the 100 largest payers of a day are known. The paid read is behind `PRIORITY_FEES_PAYERS_DAILY_ENABLED` (off by
 * default); without it a day is kept only when the ranking happened to be read in its last minutes for the Overview.
 */
export const PAYERS_REASON = {
  /** The switch is off: days are kept only by chance, or none is. */
  OFF: 'PRIORITY_FEES_PAYERS_DAILY_OFF',
  /** The switch is on and no day is stored yet. */
  WAITING: 'PRIORITY_FEES_PAYERS_DAILY_WAITING',
  /** The last stored day is more than two days old. */
  STALE: 'PRIORITY_FEES_PAYERS_DAILY_STALE',
  /** The stored days could not be read. */
  NO_DATA: 'PRIORITY_FEES_PAYERS_DAILY_NO_DATA',
  /** The day totals could not be read: no share can be given. */
  TOTALS_NO_DATA: 'PRIORITY_FEES_PAYERS_DAILY_TOTALS_NO_DATA',
} as const;

const share = z.number().min(0).max(1).nullable();
export const payersDaySchema = z.object({
  /** UTC. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** When the ranking was read, within an hour after the end of the day; null when the day was not kept, and then every figure is. */
  readAt: z.number().int().nullable(),
  /** Every HYPE of order priority paid that day, and every address that paid, not only the ranked ones. Null, with the shares, until the totals are read after the end of the day. */
  hype: z.number().nullable(),
  payers: z.number().int().nullable(),
  /** Addresses ranked: 100 at most. */
  ranked: z.number().int().nullable(),
  /** Of the day's whole HYPE: the largest payer, and the ten largest. */
  first: share,
  topTen: share,
  /** Ranked addresses that are in none of the stored rankings of the 30 days before. Null under 7 of them. */
  fresh: z.number().int().nullable(),
  /** How many of those 30 days are stored. */
  comparedDays: z.number().int(),
});
export type PayersDay = z.infer<typeof payersDaySchema>;

export const priorityFeesPayersSchema = z.object({
  /** True when the paid daily read is switched on. */
  collecting: z.boolean(),
  block: blockSchema(
    z.object({
      limit: z.number().int(),
      /** From the first stored day to the last, one entry a day. */
      days: z.array(payersDaySchema),
      /** Medians over the days that have the figure; null when none has. */
      summary: z.object({ days: z.number().int(), first: share, topTen: share, fresh: z.number().nullable(), freshDays: z.number().int() }),
      daysMissing: z.number().int(),
    })
  ),
});
export type PriorityFeesPayers = z.infer<typeof priorityFeesPayersSchema>;
