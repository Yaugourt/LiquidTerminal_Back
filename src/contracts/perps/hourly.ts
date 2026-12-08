import { z } from 'zod';

/**
 * The parts every hourly history of the Perpetuals tabs shares (open interest, funding): where a series has
 * holes and how much of its window the hourly table covers. Both are epoch milliseconds of hour labels.
 */

/** A run of missing hours: both ends are hour labels, inclusive. The values before and after the run are there. */
export const hourlyGapSchema = z.object({ fromMs: z.number().int(), toMs: z.number().int() });
export type HourlyGap = z.infer<typeof hourlyGapSchema>;

/** What a series of one window is made of. */
export const hourlyCoverageSchema = z.object({
  /** The first hour of the window that has a figure. Null when none has. */
  firstHourMs: z.number().int().nullable(),
  /** The last hour of the window that has a figure. Null when none has. */
  lastHourMs: z.number().int().nullable(),
  /** Hours of the window, and how many of them have a figure. */
  hours: z.number().int(),
  present: z.number().int(),
  /** Hours without a figure since `firstHourMs`: the sum of the gaps. */
  missingHours: z.number().int(),
});
export type HourlyCoverage = z.infer<typeof hourlyCoverageSchema>;
