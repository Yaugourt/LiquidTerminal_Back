import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * `GET /hip3/off-hours`: per New York calendar day, how much of the volume of the largest HIP-3 stock markets was traded
 * outside New York's regular session (9:30 to 16:00, the 9:00 hour counted whole as open; weekends and NYSE holidays closed
 * all day). Dollars are each hourly candle's units times its closing price (Hyperliquid's `candleSnapshot`). The day in progress
 * is not in it.
 *
 * Behind `HIP3_OFF_HOURS_ENABLED` (off by default: turning it on is the owner's decision). Off, the block is `unavailable` with
 * `OFF_HOURS_REASON.OFF` and nothing is read.
 */
export const OFF_HOURS_REASON = {
  /** The switch is off: nothing is collected. */
  OFF: 'HIP3_OFF_HOURS_OFF',
  /** The switch is on and no day is read yet. */
  NOT_READ: 'HIP3_OFF_HOURS_NOT_READ',
  /** The newest day read is more than two days old. */
  STALE: 'HIP3_OFF_HOURS_STALE',
} as const;

export const offHoursDaySchema = z.object({
  /** The New York date. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** `early`: the session ends at 13:00. */
  kind: z.enum(['trading', 'early', 'weekend', 'holiday']),
  /** Dollars traded on the markets read, the whole day. */
  volumeUsd: z.number(),
  /** The part of it traded outside the regular session. */
  closedUsd: z.number(),
  /** Markets with a trade that day. */
  markets: z.number().int(),
});
export type OffHoursDay = z.infer<typeof offHoursDaySchema>;

export const hip3OffHoursSchema = z.object({
  block: blockSchema(
    z.object({
      days: z.array(offHoursDaySchema),
      /** The markets of the last read, largest first (`xyz:NVDA`). Earlier days may have been read on another list. */
      markets: z.array(z.string()),
    })
  ),
});
export type Hip3OffHours = z.infer<typeof hip3OffHoursSchema>;
