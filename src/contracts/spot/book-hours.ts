import { z } from 'zod';
import { blockSchema } from '../perps/overview';
import { spotPairRefSchema } from './overview';

/**
 * What `GET /spot/book-hours` answers inside the standard `{ success: true, data }` envelope: what a $10,000 market
 * order cost on the most traded pairs at each UTC hour of the day, over the closed days our hourly record holds.
 * Costs are basis points of the mid price, the mean of the buy and of the sell; times are epoch milliseconds.
 */

const time = z.number().int();
const count = z.number().int().min(0);

/** One UTC hour of the day over the full days. The three figures are null when the hour has a cost on too few of them. */
export const spotBookHourSchema = z.object({
  hour: z.number().int().min(0).max(23),
  /** Median over the days. */
  bp: z.number().nullable(),
  /** First and last quartile of the days. */
  q1: z.number().nullable(),
  q3: z.number().nullable(),
});
export type SpotBookHourOfDay = z.infer<typeof spotBookHourSchema>;

/**
 * `clear`: the gap between the cheapest and the dearest hour passes `neededBp`, made from the usual spread between days
 * (`spreadBp`, the median over the hours of q3 - q1). When it does not, no hour is to be named. Several hours share an
 * extreme when their medians are equal.
 */
export const spotBookVerdictSchema = z.object({
  clear: z.boolean(),
  cheapestHours: z.array(z.number().int()).min(1),
  cheapestBp: z.number(),
  dearestHours: z.array(z.number().int()).min(1),
  dearestBp: z.number(),
  gapBp: z.number(),
  spreadBp: z.number(),
  neededBp: z.number(),
});
export type SpotBookVerdict = z.infer<typeof spotBookVerdictSchema>;

export const spotBookHoursPairSchema = spotPairRefSchema.extend({
  /** The first hour recorded of the pair; null when it has none. */
  since: time.nullable(),
  /** Full closed UTC days: what the figures are made of. */
  days: count,
  /** Readings of those days left out: a side of the levels read could not fill the order. */
  leftOut: count,
  /** The 24 hours, or none under `rules.minDays` full days. */
  hours: z.array(spotBookHourSchema),
  /** Null without the curve, or when an hour has no point. */
  verdict: spotBookVerdictSchema.nullable(),
});
export type SpotBookHoursPair = z.infer<typeof spotBookHoursPairSchema>;

export const spotBookHoursDataSchema = z.object({
  rules: z.object({ orderUsd: z.number(), minDays: count, minHoursADay: count }),
  /** The most traded first. */
  pairs: z.array(spotBookHoursPairSchema),
});
export type SpotBookHoursData = z.infer<typeof spotBookHoursDataSchema>;

export const spotBookHoursSchema = z.object({ block: blockSchema(spotBookHoursDataSchema) });
export type SpotBookHoursAnswer = z.infer<typeof spotBookHoursSchema>;

/** What Redis keeps of one read of the table. */
export const spotBookHoursCopySchema = z.object({
  computedAt: time,
  pairs: z.array(
    z.object({
      coin: z.string(),
      sinceMs: time.nullable(),
      /** The last read behind the rows used. */
      lastAt: time.nullable(),
      days: count,
      hours: z.array(z.object({ hour: z.number().int(), costs: count, leftOut: count, q1: z.number().nullable(), median: z.number().nullable(), q3: z.number().nullable() })),
    })
  ),
});
export type SpotBookHoursCopy = z.infer<typeof spotBookHoursCopySchema>;
