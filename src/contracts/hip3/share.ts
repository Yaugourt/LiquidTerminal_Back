import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * Contract of `GET /hip3/share`: HIP-3 against all perpetuals day by day, and what was traded by category, both worked
 * out from one read of our own hourly table (`perp_market_hourly`). The Zod schemas are the source of truth.
 *
 * What a day is: a complete UTC day, read at the rows labelled 23:00 that the service's own sampler wrote (the state at
 * about 23:55). Its volume is each market's ROLLING 24 h volume at that moment, never a sum of hourly rows; its open
 * interest is the level at that moment. Rows of the start-up fill are not used: the sampler writes a whole market list
 * or nothing, the fill writes the markets it could read.
 *
 * A day that cannot be compared is `null` with its `gap`, never 0:
 * - `not_sampled`: the sampler wrote no row for the day's last hour;
 * - `markets_missing`: markets that traded on the days around it are absent, and they held more than
 *   `coverage.maxMissingShare` of the native or of the HIP-3 figure.
 *
 * Units: dollars, `YYYY-MM-DD` UTC dates, epoch milliseconds. A share is HIP-3 over all, so the reader divides
 * `hip3Usd` by `totalUsd`.
 */

const nullableUsd = z.array(z.number().nullable());
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const hip3ShareGapSchema = z.enum(['not_sampled', 'markets_missing']);
export type Hip3ShareGap = z.infer<typeof hip3ShareGapSchema>;

/** One measure of the share, aligned on `days`. `hip3Usd` and `totalUsd` are null exactly when `gap` is not. */
export const hip3ShareMeasureSchema = z.object({
  hip3Usd: nullableUsd,
  totalUsd: nullableUsd,
  gap: z.array(hip3ShareGapSchema.nullable()),
});
export type Hip3ShareMeasure = z.infer<typeof hip3ShareMeasureSchema>;

export const hip3ShareDataSchema = z.object({
  /** Oldest first, from the first day the sampler wrote (at most 90 days) to yesterday. */
  days: z.array(day),
  volume: hip3ShareMeasureSchema,
  openInterest: hip3ShareMeasureSchema,
  /** Markets with a row that day, on each side; null for a day that was not sampled. */
  markets: z.object({ native: z.array(z.number().int().nullable()), hip3: z.array(z.number().int().nullable()) }),
  /** The rule behind `markets_missing`, so a reader can print it. */
  coverage: z.object({ maxMissingShare: z.number(), days: z.number().int() }),
});
export type Hip3ShareData = z.infer<typeof hip3ShareDataSchema>;

export const hip3ShareMixDataSchema = z.object({
  /** The last 35 days of `share.days` at most. */
  days: z.array(day),
  /** Largest first over these days, `other` (no category) last. Native markets are `crypto`. */
  categories: z.array(z.object({ key: z.string(), volumeUsd: nullableUsd, oiUsd: nullableUsd })),
  /** The volume of the categories together; null exactly when `gap` is not. */
  totalUsd: nullableUsd,
  gap: z.array(hip3ShareGapSchema.nullable()),
  /** The same for the open interest at the end of each day: its own gaps, a day can be whole for one figure and not for the other. */
  openInterest: z.object({ totalUsd: nullableUsd, gap: z.array(hip3ShareGapSchema.nullable()) }),
  /** When the category list applied to EVERY day was read: today's categories, also on past days. */
  categoriesReadAt: z.number().int(),
});
export type Hip3ShareMixData = z.infer<typeof hip3ShareMixDataSchema>;

/** What the shared copy in Redis holds: the two data sets as built, and when. */
export const hip3ShareCopySchema = z.object({
  computedAt: z.number().int(),
  /** Null when the table holds no sampled day in the window. */
  share: hip3ShareDataSchema.nullable(),
  /** Null when there is no sampled day, or no category list. */
  mix: hip3ShareMixDataSchema.nullable(),
});
export type Hip3ShareCopy = z.infer<typeof hip3ShareCopySchema>;

/** What `GET /hip3/share` answers inside the standard `{ success: true, data }` envelope. */
export const hip3ShareSchema = z.object({
  updatedAt: z.number().int(),
  share: blockSchema(hip3ShareDataSchema),
  mix: blockSchema(hip3ShareMixDataSchema),
});
export type Hip3Share = z.infer<typeof hip3ShareSchema>;
