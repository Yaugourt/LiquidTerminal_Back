import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { addressMarksSchema } from './overview';

/**
 * What `GET /traders/activity` answers inside `{ success: true, data }`: is the number of addresses that trade rising or
 * falling, and which addresses execute the most. Counts are addresses (not people) with at least one fill, from the data
 * indexer; the hourly series is our own sampling of its 24 h count. Times are epoch milliseconds, shares are fractions,
 * `changePct` is a percent. A figure that is not known is `null` with its reason.
 */

export const SERIES_WINDOWS = ['7d', '30d', 'all'] as const;
export const ACTIVE_HOURS = [1, 4, 12, 24, 168] as const;

export const activityRequestSchema = z.object({
  series: z.enum(SERIES_WINDOWS),
  hours: z.union([z.literal(1), z.literal(4), z.literal(12), z.literal(24), z.literal(168)]),
});
export type ActivityRequest = z.infer<typeof activityRequestSchema>;

const rankedCount = z.object({ count: z.number().int(), rankedAt: z.number().int().nullable() });

/** `glance`: the four counts, each with its share of the next longer window (null when either is missing). */
export const activityGlanceSchema = z.object({
  traded24h: z.object({ count: z.number().int(), changePct: z.number().nullable(), readAt: z.number().int() }).nullable(),
  traded7d: rankedCount.nullable(),
  traded30d: rankedCount.nullable(),
  tradedAll: rankedCount.nullable(),
  shares: z.object({ dayOfWeek: z.number().nullable(), weekOfMonth: z.number().nullable(), monthOfAll: z.number().nullable() }),
});

const point = z.object({ time: z.number().int(), value: z.number() });

/**
 * `series`: the hourly samples of the 24 h count over the window, which ends at the last sample kept. The hour in
 * progress (rewritten until it ends) is marked and never used for the peak, the low or the change. Missing hours are
 * listed as gaps, never joined.
 */
export const activitySeriesSchema = z.object({
  window: z.enum(SERIES_WINDOWS),
  points: z.array(point),
  /** The start of the hour in progress when the last sample is still being rewritten, else null. */
  hourInProgress: z.number().int().nullable(),
  peak: point.nullable(),
  low: point.nullable(),
  change: z.object({ from: point, to: point, pct: z.number().nullable() }).nullable(),
  gaps: z.array(z.object({ from: z.number().int(), hours: z.number().int() })),
  missingHours: z.number().int(),
  /** The first sample kept, and the whole days since. */
  keptFrom: z.number().int(),
  keptDays: z.number().int(),
});

/** `weekday`: the mean count of the UTC days kept, per weekday (0 is Monday), with their count of days. The count of a day is its 23:00 sample. */
export const activityWeekdaySchema = z.object({
  daysComplete: z.number().int(),
  days: z.array(z.object({ weekday: z.number().int(), days: z.number().int(), mean: z.number() })),
});

export const activeRowSchema = addressMarksSchema.extend({
  rank: z.number().int(),
  address: z.string(),
  fills: z.number().int(),
  volume: z.number(),
  markets: z.number().int(),
  fillsPerMinute: z.number(),
  lastFill: z.number().int().nullable(),
});
export type ActiveRow = z.infer<typeof activeRowSchema>;

/** `mostActive`: the rows the data indexer gives for the window (at most 100: rows read, never a population). */
export const activityMostActiveSchema = z.object({
  hours: z.number().int(),
  rowsRead: z.number().int(),
  rows: z.array(activeRowSchema),
});

export const tradersActivitySchema = z.object({
  request: activityRequestSchema,
  glance: blockSchema(activityGlanceSchema),
  series: blockSchema(activitySeriesSchema),
  weekday: blockSchema(activityWeekdaySchema),
  mostActive: blockSchema(activityMostActiveSchema),
});
export type TradersActivity = z.infer<typeof tradersActivitySchema>;
