import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { hip4AsOfSchema, hip4CategorySchema, hip4FeeScaleSummarySchema } from './digest';
import { hip4GapSchema } from './fills';
import { hip4PricedMarketSchema } from './price';

/**
 * What the two routes of the Activity tab answer inside the standard `{ success: true, data }` envelope:
 * `GET /hip4/activity` (what moves by the minute) and `GET /hip4/activity/history` (the days and the hours of the day).
 * The envelope of a block is that of the Overview: `data` is null exactly when `status` is `unavailable`, absence is
 * `null`, a true zero stays 0.
 *
 * Two sources that are never mixed inside one figure: the data provider's series (fills, buy notional, fees, users) and
 * Hyperliquid's market state (contracts of the last 24 hours). A FILL is one user's side of a trade: a trade between two
 * users makes two. Units: contracts are not dollars; notional and fees are USDC; shares are fractions; times are epoch
 * milliseconds; a day and an hour are UTC and named by their first instant.
 */

const time = z.number().int();
const count = z.number().int().min(0);
const nullableNumber = z.number().nullable();

/** The four measures of a bucket of the provider's series. `users` are the distinct users of the bucket: they never add up across buckets. */
export const hip4ActivityMeasuresSchema = z.object({ fills: z.number().min(0), buyNotionalUsdc: z.number(), feesUsdc: z.number(), users: z.number().min(0) });
export type Hip4ActivityMeasures = z.infer<typeof hip4ActivityMeasuresSchema>;

const dayValue = z.object({ at: time, value: z.number() });

/** `glance`: the last complete UTC day, and the complete days of the 30 calendar days that end with it. */
export const hip4ActivityGlanceSchema = z.object({
  day: hip4ActivityMeasuresSchema.extend({ at: time }),
  /** The complete days the sums and the extremes are made of: 30, or fewer when the series holds fewer. */
  window: z.object({ from: time, to: time, days: count }),
  sums: hip4ActivityMeasuresSchema.omit({ users: true }),
  peak: z.object({ fills: dayValue, buyNotionalUsdc: dayValue, feesUsdc: dayValue }),
  users: z.object({ highest: dayValue, lowest: dayValue }),
});
export type Hip4ActivityGlance = z.infer<typeof hip4ActivityGlanceSchema>;

/** The open markets of one category or one deployer, by contracts of the last 24 hours. */
const whereRow = z.object({
  marketsOpen: count,
  /** Markets with at least one contract in 24 h; null when the contexts are missing. */
  marketsTraded: count.nullable(),
  contracts24h: nullableNumber,
  shareOfContracts: nullableNumber,
});
export const hip4WhereCategoryRowSchema = whereRow.extend({ category: hip4CategorySchema });
export const hip4WhereDeployerRowSchema = whereRow.extend({
  /** The registry name, or `protocol`. Every registry entry has a row, one with no market says 0. */
  deployer: z.string(),
  inRegistry: z.boolean(),
  feeScale: hip4FeeScaleSummarySchema.nullable(),
});

/** `where`: where the contracts of the last 24 hours are. Rows by contracts, the most first; `protocol` keeps its rank. */
export const hip4ActivityWhereSchema = z.object({
  marketsOpen: count,
  marketsTraded: count.nullable(),
  contracts24h: nullableNumber,
  byCategory: z.array(hip4WhereCategoryRowSchema),
  byDeployer: z.array(hip4WhereDeployerRowSchema),
});
export type Hip4ActivityWhere = z.infer<typeof hip4ActivityWhereSchema>;

/** `mostTraded`: the 25 markets with the most contracts at most; a market with none is never a row. */
export const hip4ActivityMostTradedSchema = z.object({
  rows: z.array(
    hip4PricedMarketSchema.extend({
      shareOfContracts: nullableNumber,
      /** The share of this market and of all those above it. */
      cumulativeShare: nullableNumber,
    })
  ),
});
export type Hip4ActivityMostTraded = z.infer<typeof hip4ActivityMostTradedSchema>;

/** One class of size, in contracts: `min` to `max` inclusive, `max` null for the last one. */
export const hip4SizeClassSchema = z.object({ min: z.number(), max: z.number().nullable(), fills: count, contracts: z.number(), notionalUsdc: z.number() });

/**
 * `sizes`: every trade line the live stream delivered over the last 24 hours at most, counted by size (the technical
 * lines, splits, merges and negations, are left out). A count of what was received, never an estimate of the rest:
 * `coveredMs` says how much of the 24 hours it covers, the gaps taken out. `contracts` and `notionalUsdc` add up the
 * lines, so a trade between two users counts on both sides: neither compares with `contracts24h` or the buy notional.
 */
export const hip4ActivitySizesSchema = z.object({
  from: time,
  to: time,
  coveredMs: count,
  /** The intervals the stream missed inside the window, the latest last. */
  gaps: z.array(hip4GapSchema),
  fills: count,
  contracts: z.number(),
  notionalUsdc: z.number(),
  classes: z.array(hip4SizeClassSchema),
});
export type Hip4ActivitySizes = z.infer<typeof hip4ActivitySizesSchema>;

export const hip4ActivitySchema = z.object({
  asOf: hip4AsOfSchema,
  glance: blockSchema(hip4ActivityGlanceSchema),
  where: blockSchema(hip4ActivityWhereSchema),
  mostTraded: blockSchema(hip4ActivityMostTradedSchema),
  sizes: blockSchema(hip4ActivitySizesSchema),
});
export type Hip4Activity = z.infer<typeof hip4ActivitySchema>;

/**
 * A day the fills step up without the buy notional following: at least twice the fills of the day before, and over the
 * seven complete days from it the mean fills at least doubled AND rose at least 1.67 times more than the mean buy
 * notional did, against the seven before. So a step is only known once its seven days are complete, and never where one
 * of those fifteen days is missing. A mean of fills is never taken across one. The cause is not known here.
 */
export const hip4ActivityStepSchema = z.object({
  at: time,
  before: hip4ActivityMeasuresSchema,
  on: hip4ActivityMeasuresSchema,
});
export type Hip4ActivityStep = z.infer<typeof hip4ActivityStepSchema>;

/** `days`: every complete UTC day of the series, the oldest first, and the steps found in it. The day in progress is never in it. */
export const hip4ActivityDaysSchema = z.object({
  points: z.array(hip4ActivityMeasuresSchema.extend({ at: time })),
  /** Days missing between the first and the last point: never drawn as 0. */
  missingDays: count,
  steps: z.array(hip4ActivityStepSchema),
});
export type Hip4ActivityDays = z.infer<typeof hip4ActivityDaysSchema>;

/** The mean of each UTC hour of the day over complete days, with the lowest and the highest day. */
export const hip4HourOfDaySchema = z.object({
  hour: z.number().int().min(0).max(23),
  mean: hip4ActivityMeasuresSchema,
  low: hip4ActivityMeasuresSchema,
  high: hip4ActivityMeasuresSchema,
});

/**
 * `hours`: when in the day. Two periods, each cut at the latest step so that no mean crosses one: `cutAtStep` says it.
 * `month` holds 28 complete days at most, `week` 7. A day with a missing hour is left out of both.
 */
const hoursPeriod = z.object({ from: time, to: time, days: count, cutAtStep: z.boolean(), hours: z.array(hip4HourOfDaySchema).length(24) });
export const hip4ActivityHoursSchema = z.object({ month: hoursPeriod, week: hoursPeriod });
export type Hip4ActivityHours = z.infer<typeof hip4ActivityHoursSchema>;

export const hip4ActivityHistorySchema = z.object({
  days: blockSchema(hip4ActivityDaysSchema),
  hours: blockSchema(hip4ActivityHoursSchema),
});
export type Hip4ActivityHistory = z.infer<typeof hip4ActivityHistorySchema>;
