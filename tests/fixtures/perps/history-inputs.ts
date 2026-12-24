import type { MetricHistoryPoint } from '../../../src/types/metrics-history.types';

/**
 * Hourly samples as the metrics loop leaves them: one row per hour, labelled by
 * the hour, holding the last sample taken in it (at :55, the loop runs every
 * 5 minutes) and, from the change that added it, the moment it was read.
 */

const HOUR = 3_600_000;
const LAST_SAMPLE_IN_HOUR_MS = 55 * 60_000;

export interface RowsOptions {
  /** First and last hour bucket, epoch ms (a multiple of an hour). */
  from: number;
  to: number;
  /** The value of a row, from the moment it was read. */
  value: (readAt: number) => number;
  meta?: (readAt: number) => Record<string, number>;
  /** Rows written before `meta.sampledAt` existed. */
  withoutSampledAt?: boolean;
  /** Hours with no row (the loop was down). */
  missing?: (bucket: number) => boolean;
}

export function hourlyRows(options: RowsOptions): MetricHistoryPoint[] {
  const rows: MetricHistoryPoint[] = [];
  for (let bucket = options.from; bucket <= options.to; bucket += HOUR) {
    if (options.missing?.(bucket)) continue;
    const readAt = bucket + LAST_SAMPLE_IN_HOUR_MS;
    const meta = { ...(options.meta?.(readAt) ?? {}), ...(options.withoutSampledAt ? {} : { sampledAt: readAt }) };
    rows.push({ time: bucket, value: options.value(readAt), meta });
  }
  return rows;
}

/** The moment a day's value was read must tell which row a day picked: a value that grows with it. */
export const growing = (base: number) => (readAt: number): number => base + readAt / HOUR;

export const feesMeta = (readAt: number): Record<string, number> => ({ feesSpot: 1_000 + readAt / HOUR, feesPerpUsdc: 2_000 + readAt / HOUR });

/*
 * The history of the mockup's reading, for the routes' recorded answer: 36 days
 * of the fees sample (the HIP-3 part from the 14th of the month before the
 * reading), and 30 hours of the Overview's own two series, ending at the hour
 * of the reading. Values are made up to the mockup's size.
 */

const DAY = 24 * HOUR;
const hourOfWeek = (readAt: number): number => Math.floor(readAt / HOUR) % 168;
/** Fees grow a little every day, so a week is not the week before. */
const dayTrend = (readAt: number): number => (Math.floor(readAt / DAY) - Math.floor(Date.UTC(2026, 9, 1) / DAY)) * 8_000;

export function feesHistory(now: number, hip3From: number): MetricHistoryPoint[] {
  const last = Math.floor(now / HOUR) * HOUR;
  return hourlyRows({
    from: last - 36 * DAY,
    to: last,
    value: (readAt) => 4_000_000 + Math.round(hourOfWeek(readAt) * 3_000) + dayTrend(readAt),
    meta: (readAt) => ({
      feesSpot: 900_000 + Math.round(hourOfWeek(readAt) * 500),
      feesPerpUsdc: 3_100_000 + Math.round(hourOfWeek(readAt) * 2_500),
      ...(readAt >= hip3From ? { hip3Fees24h: 120_000 + (Math.floor(readAt / HOUR) % 24) * 1_000 } : {}),
    }),
  });
}

export function overviewHistory(now: number, value: number): MetricHistoryPoint[] {
  const last = Math.floor(now / HOUR) * HOUR;
  return hourlyRows({ from: last - 30 * HOUR, to: last, value: (readAt) => value + Math.round(hourOfWeek(readAt) * 1_000_000) });
}
