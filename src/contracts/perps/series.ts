import { z } from 'zod';

/**
 * What `GET /perps/series` answers inside the standard `{ success: true, data }`
 * envelope, and the shape the background loops keep in Redis: the last 7 days
 * of hourly prices of the markets the Overview shows, and of hourly funding of
 * the markets it lists for it.
 *
 * Every array is a line on a fixed hourly step (`SERIES_STEP_MS`): the point
 * `i` is the hour that starts at `t0 + i * step`. An hour that has no figure is
 * `null` in the middle of a line, never filled in; a line is never padded at
 * either end. A market with fewer than 24 figures is not served.
 *
 * Units:
 * - `price.c`: the closing price of each hourly candle, in dollars. The hour in
 *   progress is not in it: the front draws the line to the mark of the row.
 * - `price.open`: the opening price of the first candle (the price at `t0`), what
 *   `chg7d` of the market rows is measured from.
 * - `price.vUsdK`: the dollar volume of each hour, in THOUSANDS of dollars, 3
 *   significant figures, aligned with `c`. An estimate: the candle's base volume
 *   `v` times its CLOSING price. `null` when the hour has no usable candle (0 is
 *   a real 0). Absent on lines written before it was kept.
 * - `funding.f`: the hourly funding rate paid at the start of each hour, a
 *   fraction (0.0001 is 0.01 % an hour). The hour that has just started is in it.
 * - `t0`, `readAt`: epoch milliseconds. `readAt` is when that market's line was
 *   read upstream.
 */

export const SERIES_STEP_MS = 3_600_000;

const nullableNumber = z.number().nullable();

export const priceSeriesSchema = z.object({
  t0: z.number().int(),
  readAt: z.number().int(),
  open: z.number(),
  c: z.array(nullableNumber),
  vUsdK: z.array(nullableNumber).optional(),
});
export type PriceSeries = z.infer<typeof priceSeriesSchema>;

export const fundingSeriesSchema = z.object({
  t0: z.number().int(),
  readAt: z.number().int(),
  f: z.array(nullableNumber),
});
export type FundingSeries = z.infer<typeof fundingSeriesSchema>;

export const perpsSeriesSchema = z.object({
  /** The oldest line of each group, when it was read; null when the group has no line. */
  readAt: z.object({ price: z.number().int().nullable(), funding: z.number().int().nullable() }),
  step: z.literal(SERIES_STEP_MS),
  /** By market id (`BTC`, `xyz:SOXL`). */
  price: z.record(z.string(), priceSeriesSchema),
  funding: z.record(z.string(), fundingSeriesSchema),
});
export type PerpsSeries = z.infer<typeof perpsSeriesSchema>;

/** What a loop keeps of one group in Redis: its lines, and when each market was last wanted. */
export const storedGroupSchema = <T extends z.ZodType>(line: T) =>
  z.object({
    /** When the last pass ended, epoch ms. */
    at: z.number().int(),
    /** Market id to the last time it was in the lists; a market not seen for 3 hours is dropped with its line. */
    wanted: z.record(z.string(), z.number().int()),
    series: z.record(z.string(), line),
  });
export type StoredGroup<T> = { at: number; wanted: Record<string, number>; series: Record<string, T> };
