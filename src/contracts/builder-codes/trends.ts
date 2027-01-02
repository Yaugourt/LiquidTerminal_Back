import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { builderNameSchema, reasonedSchema } from './rows';

/**
 * What `GET /builder-codes/trends?range=` answers inside `{ success: true, data }`: the daily history of builder fees
 * from the stored daily files of Hyperliquid, and the recent windows of the data indexer, one block per panel (the
 * envelope of a block is the one of the Perpetuals Overview).
 *
 * Every daily block carries `days` (UTC dates, oldest first) and arrays aligned to it. A day with no reading (no file
 * yet, a late file, a day being read again, or a total under 5 % of the median of the 60 read days before it) is `null`
 * in every series: never 0, never joined. A builder with no row on a read day is a true 0, unless its own files were not
 * read up to that day: it is then `null` in its own series, and `coverage.behind` says what the sums of those days lack.
 *
 * Units: dollars for fees, a count for pairs and builders, fractions for shares (0.19 = 19 %). Pairs are builder-user
 * pairs summed over builders: they are never called users, a user of two builders is in both.
 */

export const builderCodesTrendsRangeSchema = z.enum(['30d', '90d', '180d', 'all']);
export type BuilderCodesTrendsRangeValue = z.infer<typeof builderCodesTrendsRangeSchema>;
export const builderCodesTrendsQuerySchema = z.object({ range: builderCodesTrendsRangeSchema.default('90d') });
export type BuilderCodesTrendsQuery = z.infer<typeof builderCodesTrendsQuerySchema>;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const series = z.array(z.number().nullable());

/** `coverage`: which days of the range were read. Said once on the page. */
export const builderCodesCoverageSchema = z.object({
  range: builderCodesTrendsRangeSchema,
  firstDay: day,
  lastReadDay: day.nullable(),
  daysInRange: z.number().int(),
  daysRead: z.number().int(),
  missingDays: z.array(day),
  /** Builders in the table of tracked builders: every sum of the daily blocks is over them, not over every builder. */
  tracked: z.number().int(),
  /**
   * The tracked builders whose files were not read up to the last day read, each counted once; the first day of the range
   * that lacks one of them; and how many of them lack every day since that one. Null when none is behind.
   */
  behind: z.object({ builders: z.number().int(), from: day, sinceFrom: z.number().int() }).nullable(),
});
export type BuilderCodesCoverage = z.infer<typeof builderCodesCoverageSchema>;

export const builderCodesFeeSeriesSchema = z.object({
  address: z.string(),
  name: builderNameSchema,
  /** The builder fees over the days read of the range. */
  total: z.number(),
  fees: series,
});
export type BuilderCodesFeeSeries = z.infer<typeof builderCodesFeeSeriesSchema>;

/** `fees`: builder fees per day, the largest builders of the range (largest first) and every other builder summed. */
export const builderCodesDailyFeesSchema = z.object({
  days: z.array(day),
  builders: z.array(builderCodesFeeSeriesSchema),
  others: z.object({ count: z.number().int(), total: z.number(), fees: series }),
  /** All tracked builders, per day. */
  total: series,
});
export type BuilderCodesDailyFees = z.infer<typeof builderCodesDailyFeesSchema>;

/**
 * `pairs`: builder-user pairs per day, summed over builders. `newPairs`, a part of them: the pairs of the day that were
 * never seen before, a user's first day through that builder. New to an app, not new to Hyperliquid.
 */
export const builderCodesPairsSchema = z.object({ days: z.array(day), pairs: series, newPairs: series });
export type BuilderCodesPairs = z.infer<typeof builderCodesPairsSchema>;

/** `active`: builders with at least one fill, per day. */
export const builderCodesActiveSchema = z.object({ days: z.array(day), active: series });
export type BuilderCodesActive = z.infer<typeof builderCodesActiveSchema>;

/** `concentration`: the share of each day's builder fees held by that day's largest 1, 5 and 10 builders, over all tracked builders. */
export const builderCodesConcentrationDailySchema = z.object({
  days: z.array(day),
  top1: series,
  top5: series,
  top10: series,
});
export type BuilderCodesConcentrationDaily = z.infer<typeof builderCodesConcentrationDailySchema>;

/**
 * `rates`: what each app charges, one value a day: its builder fees of the day over the volume of the same fills, in basis
 * points (1 bp = $1 on $10,000), for the largest builders by fees of the last 30 days whatever the range asked. Fees and
 * volume come from the same daily files, fill by fill, each user's side in full, so the ratio is the average rate charged.
 * Perpetuals, spot and outcome markets are in one figure; the buying side of a spot trade carries no builder fee. The
 * exchange's own trading fee is not in it.
 */
export const builderCodesRateSeriesSchema = z.object({
  address: z.string(),
  name: builderNameSchema,
  /** Builder fees and volume over the days read. */
  fees: z.number(),
  volume: z.number(),
  /** `fees` over `volume`: the average weighted by volume. */
  averageBp: z.number(),
  /** The median of the days in `bp`. */
  medianBp: z.number(),
  /** Aligned to `days`; null for a day not read, or without volume. */
  bp: series,
});
export type BuilderCodesRateSeries = z.infer<typeof builderCodesRateSeriesSchema>;
export const builderCodesRatesSchema = z.object({
  days: z.array(day),
  builders: z.array(builderCodesRateSeriesSchema),
  /** The most a builder may charge, by the exchange's documentation. */
  limitsBp: z.object({ perps: z.number(), spot: z.number() }),
});
export type BuilderCodesRates = z.infer<typeof builderCodesRatesSchema>;

/** One Monday to Sunday week (UTC). Figures only when all 7 days were read, for every builder followed. */
export const builderCodesWeekSchema = z.object({
  start: day,
  end: day,
  daysRead: z.number().int(),
  /** 7 once the week is over; while it is in progress, its days up to the last one the range shows. */
  daysDue: z.number().int(),
  /** Builders followed whose files stop before the last day read of the week. */
  buildersMissing: z.number().int(),
  complete: z.boolean(),
  builderFees: reasonedSchema,
  pairsPerDay: reasonedSchema,
  /** Against the week before, only between two complete weeks. */
  change: reasonedSchema,
});
export type BuilderCodesWeek = z.infer<typeof builderCodesWeekSchema>;

/** `weeks`: the last 13 weeks, newest first. `partial` counts those not fully read: the one in progress is in neither count unless a day of it is missing. */
export const builderCodesWeeksSchema = z.object({ rows: z.array(builderCodesWeekSchema), complete: z.number().int(), partial: z.number().int() });
export type BuilderCodesWeeks = z.infer<typeof builderCodesWeeksSchema>;

/** One recent window from the data indexer's totals (another source than the daily files). */
export const builderCodesRecentRowSchema = z.object({
  window: z.enum(['24h', '7d', '30d']),
  builderFees: z.number(),
  previous: z.number().nullable(),
  change: reasonedSchema,
});
export type BuilderCodesRecentRow = z.infer<typeof builderCodesRecentRowSchema>;
export const builderCodesRecentSchema = z.object({ rows: z.array(builderCodesRecentRowSchema) });
export type BuilderCodesRecent = z.infer<typeof builderCodesRecentSchema>;

export const builderCodesTrendsSchema = z.object({
  asOf: z.object({ historyAt: z.number().int().nullable(), statsAt: z.number().int().nullable() }),
  coverage: blockSchema(builderCodesCoverageSchema),
  fees: blockSchema(builderCodesDailyFeesSchema),
  pairs: blockSchema(builderCodesPairsSchema),
  active: blockSchema(builderCodesActiveSchema),
  concentration: blockSchema(builderCodesConcentrationDailySchema),
  rates: blockSchema(builderCodesRatesSchema),
  weeks: blockSchema(builderCodesWeeksSchema),
  recent: blockSchema(builderCodesRecentSchema),
});
export type BuilderCodesTrends = z.infer<typeof builderCodesTrendsSchema>;
