import { z } from 'zod';

/**
 * The revenue block of `GET /perps/overview`: what the protocol's fees were,
 * as one rolling figure and 30 daily points, from our own hourly samples of the
 * data indexer's `total-fees-24h` (`metric_snapshots`, see
 * `src/services/perps/perps.history.ts`).
 *
 * Units: dollars; times are epoch milliseconds; `day` is a UTC date. A figure
 * that cannot be known is `null`, and a day with no sample is absent from
 * `daily` and named in `coverage.missing`: it is never filled with 0.
 * These are fees paid, not revenue to the protocol or to holders.
 */

const nullableNumber = z.number().nullable();

/** One UTC day: the fees of the 24 hours that ended at 00:00 UTC of the next day. */
export const revenueDaySchema = z.object({
  /** UTC date, `2026-12-05`. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Total fees of the day. */
  fees: z.number(),
  /** The perpetual part of the total (`feesPerpUsdc`). Null when the sample did not carry it. */
  perp: nullableNumber,
  /** The spot part of the total (`feesSpot`). Null when the sample did not carry it. */
  spot: nullableNumber,
  /** HIP-3 fees of the day. Null for the days sampled before the HIP-3 part was kept: never 0. */
  hip3: nullableNumber,
  /**
   * `exact`: the sample was taken within 10 minutes of 00:00 UTC.
   * `nearest`: the closest sample within 90 minutes (or an older sample whose
   * own time was not stored, so its distance is an estimate).
   */
  quality: z.enum(['exact', 'nearest']),
});
export type RevenueDay = z.infer<typeof revenueDaySchema>;

export const revenueBlockSchema = z.object({
  /** Total protocol fees of the last 24 hours (a rolling window), from the latest sample. */
  fees24hUsd: z.number(),
  /** Perpetual part of it (`feesPerpUsdc`). Whether this includes HIP-3 is not confirmed by the data indexer. */
  perpUsd: nullableNumber,
  spotUsd: nullableNumber,
  /** HIP-3 fees of the last 24 hours: the sum of the HIP-3 markets' own 24 h fees. Null when a live market has none. */
  hip3Usd: nullableNumber,
  /** Always null: it would be `perpUsd - hip3Usd`, and what `perpUsd` contains is not confirmed. */
  nativePerpUsd: z.null(),
  /** Mean of the last 7 daily points over the mean of the 7 before, minus 1 (a fraction). Null unless the last 14 days are all present. */
  vsPrev7d: nullableNumber,
  /** The last 30 UTC days that have a sample, oldest first. */
  daily: z.array(revenueDaySchema),
  coverage: z.object({
    /** First and last UTC day of the 30-day window. */
    from: z.string(),
    to: z.string(),
    /** Days of the window that have a point. */
    days: z.number().int(),
    /** Days of the window with no usable sample. */
    missing: z.array(z.string()),
  }),
  /** The window of each kind of figure, so the screen can say it: the two are never mixed unlabelled. */
  definition: z.object({ current: z.literal('rolling-24h'), daily: z.literal('utc-day') }),
});
export type RevenueBlock = z.infer<typeof revenueBlockSchema>;
