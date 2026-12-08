import type { RevenueBlock, RevenueDay } from '../../contracts/perps/revenue';
import { METRIC, type MetricHistoryPoint, type MetricKey } from '../../types/metrics-history.types';
import type { Hip3UniverseMarket } from '../hip3/hip3-universe.core';
import type { PerpsSnapshot } from './perps.snapshot.service';

/*
 * What the Perpetuals Overview keeps of its own past, without any I/O: the
 * samples the metrics loop writes every 5 minutes (one row an hour, the last
 * sample of the hour wins) in, "vs yesterday" and the revenue block out.
 *
 * Why a sample has its own time. A row is labelled by its hour, but the loop
 * rewrites it every 5 minutes, so the row labelled 00:00 holds what was read
 * at about 00:55. The fees of a UTC day are the 24 h window read at 00:00 of
 * the next day, which is the row labelled 23:00 (read at about 23:55), not the
 * one labelled 00:00. Rows therefore carry `meta.sampledAt`, the moment they
 * were read; a row written before it existed is taken as read at the end of
 * its hour, and is never called exact.
 */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
/** How often the metrics loop samples. */
export const SAMPLE_INTERVAL_MS = 5 * 60_000;
/** A sample stands for a moment when it was read within this long of it, else the moment has none. */
export const SAMPLE_TOLERANCE_MS = 90 * 60_000;
/** A daily point read within this long of 00:00 UTC (two sampling periods) is exact, else nearest. */
export const EXACT_WITHIN_MS = 2 * SAMPLE_INTERVAL_MS;
/** The latest fees sample is stale after three missed samples. */
export const REVENUE_STALE_AFTER_MS = 3 * SAMPLE_INTERVAL_MS;
/** Daily points in the revenue block. */
export const REVENUE_DAYS = 30;
/** The trend needs the 14 latest days: 7 against the 7 before. */
export const TREND_DAYS = 7;
/** Hours of fees samples a read needs: the window, the day it started on, and the tolerance. */
export const REVENUE_READ_HOURS = REVENUE_DAYS * 24 + 26;
/** Hours of the Overview's own samples a read needs: 24 h back, plus the tolerance and the bucket. */
export const YESTERDAY_READ_HOURS = 24 + 4;

/** The part of an hour's row the last sample of that hour was read after, when the row says nothing about it. */
const LEGACY_READ_AFTER_BUCKET_MS = HOUR_MS - SAMPLE_INTERVAL_MS;

/** When a row was read: its own record of it, else an estimate from its hour (then `known` is false). */
export function sampleTime(point: MetricHistoryPoint): { at: number; known: boolean } {
  const stored = point.meta?.sampledAt;
  if (typeof stored === 'number' && Number.isFinite(stored)) return { at: stored, known: true };
  return { at: point.time + LEGACY_READ_AFTER_BUCKET_MS, known: false };
}

export interface NearestSample {
  point: MetricHistoryPoint;
  /** When it was read. */
  at: number;
  /** False when `at` is an estimate. */
  known: boolean;
  /** How far `at` is from the moment asked for. */
  offsetMs: number;
}

const usable = (point: MetricHistoryPoint): boolean => Number.isFinite(point.value) && point.value > 0;

/** The sample read closest to `target` and within `toleranceMs` of it (the earlier one on a tie); null when there is none. */
export function nearestSample(points: readonly MetricHistoryPoint[], target: number, toleranceMs: number = SAMPLE_TOLERANCE_MS): NearestSample | null {
  let best: NearestSample | null = null;
  for (const point of points) {
    if (!usable(point)) continue;
    const { at, known } = sampleTime(point);
    const offsetMs = Math.abs(at - target);
    if (offsetMs > toleranceMs) continue;
    if (best === null || offsetMs < best.offsetMs || (offsetMs === best.offsetMs && at < best.at)) best = { point, at, known, offsetMs };
  }
  return best;
}

/** UTC date of a moment, `2026-12-05`. */
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** A figure of an Overview total 24 hours ago, and when that sample was read. */
export interface PastSample {
  value: number;
  at: number;
}

/** The sample of a series nearest to 24 h before `now`, within the tolerance; null in the first 24 hours of the series. */
export function sampleOf24hAgo(points: readonly MetricHistoryPoint[], now: number): PastSample | null {
  const found = nearestSample(points, now - DAY_MS);
  return found ? { value: found.point.value, at: found.at } : null;
}

/** Change of `current` since `past`, a fraction. Null when either is missing, or the past figure is 0. */
export function changeSince(current: number | null, past: PastSample | null): number | null {
  return current === null || past === null || past.value === 0 ? null : current / past.value - 1;
}

const metaNumber = (point: MetricHistoryPoint, key: string): number | null => {
  const value = point.meta?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

/**
 * The fees of the 30 UTC days that ended before `now`'s day, each from the
 * sample read nearest to 00:00 UTC of the next day. A day with no sample within
 * the tolerance is missing: left out of `daily`, named in `coverage`, never 0.
 */
function dailyFees(points: readonly MetricHistoryPoint[], now: number): { daily: RevenueDay[]; coverage: RevenueBlock['coverage']; window: Array<RevenueDay | null> } {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const window = Array.from({ length: REVENUE_DAYS }, (_, index): RevenueDay | null => {
    const dayStart = today - (REVENUE_DAYS - index) * DAY_MS;
    const found = nearestSample(points, dayStart + DAY_MS);
    if (!found) return null;
    return {
      day: utcDay(dayStart),
      fees: found.point.value,
      perp: metaNumber(found.point, 'feesPerpUsdc'),
      spot: metaNumber(found.point, 'feesSpot'),
      hip3: metaNumber(found.point, 'hip3Fees24h'),
      quality: found.known && found.offsetMs <= EXACT_WITHIN_MS ? 'exact' : 'nearest',
    };
  });
  const daily = window.filter((day): day is RevenueDay => day !== null);
  const missing = window.flatMap((day, index) => (day === null ? [utcDay(today - (REVENUE_DAYS - index) * DAY_MS)] : []));
  return {
    daily,
    window,
    coverage: { from: utcDay(today - REVENUE_DAYS * DAY_MS), to: utcDay(today - DAY_MS), days: daily.length, missing },
  };
}

/** Mean of the last 7 days over the mean of the 7 before, minus 1. Null unless all of the latest 14 days are present. */
function trendVsPreviousWeek(window: ReadonlyArray<RevenueDay | null>): number | null {
  const latest = window.slice(-2 * TREND_DAYS);
  if (latest.length < 2 * TREND_DAYS || latest.some((day) => day === null)) return null;
  const mean = (days: ReadonlyArray<RevenueDay | null>): number => days.reduce((sum, day) => sum + (day as RevenueDay).fees, 0) / days.length;
  const previous = mean(latest.slice(0, TREND_DAYS));
  return previous === 0 ? null : mean(latest.slice(TREND_DAYS)) / previous - 1;
}

/** The revenue block's data, and what the block's status needs to know about the latest sample. */
export interface RevenueRead {
  block: RevenueBlock;
  /** When the latest sample was read; null when it predates the record of it. */
  readAt: number | null;
  /** The moment the latest sample's age is counted from: `readAt`, else the end of its hour. */
  measuredAt: number;
}

/**
 * The revenue block from the stored hourly samples of `total_fees_24h`
 * (oldest first, over `REVENUE_READ_HOURS`). Null when there is no sample.
 */
export function buildRevenue(points: readonly MetricHistoryPoint[], now: number): RevenueRead | null {
  const latest = [...points].reverse().find(usable);
  if (!latest) return null;
  const { daily, coverage, window } = dailyFees(points, now);
  const time = sampleTime(latest);
  return {
    readAt: time.known ? time.at : null,
    measuredAt: time.known ? time.at : latest.time + HOUR_MS,
    block: {
      fees24hUsd: latest.value,
      perpUsd: metaNumber(latest, 'feesPerpUsdc'),
      spotUsd: metaNumber(latest, 'feesSpot'),
      hip3Usd: metaNumber(latest, 'hip3Fees24h'),
      nativePerpUsd: null,
      vsPrev7d: trendVsPreviousWeek(window),
      daily,
      coverage,
      definition: { current: 'rolling-24h', daily: 'utc-day' },
    },
  };
}

/**
 * HIP-3 fees of the last 24 hours: the sum of the HIP-3 markets' own 24 h fees
 * in the universe copy (the data indexer's per-market read, every minute, no
 * credit of its own). Null unless every market that is not halted has its figure:
 * a sum with a live market missing would be a smaller number passed off as the whole.
 */
export function hip3FeesUsd(markets: readonly Hip3UniverseMarket[]): number | null {
  let sum = 0;
  let seen = 0;
  for (const market of markets) {
    const fees = market.reference?.fees24hUsd ?? null;
    if (fees === null) {
      if (!market.isHalted) return null;
      continue;
    }
    sum += fees;
    seen++;
  }
  return seen === 0 ? null : sum;
}

/** One hourly sample of the Overview's own series, ready to store. */
export interface OverviewSample {
  metric: MetricKey;
  value: number;
  meta: { native: number; hip3: number; sampledAt: number };
}

/**
 * Why a snapshot must not be sampled, or null when it may: it is whole (both
 * sources have a copy) and `ok`. Every sampler of the Perpetuals pages asks this
 * one question, so none of them writes a figure the page itself would not show as fresh.
 */
export function snapshotUnfitReason(snapshot: PerpsSnapshot | null): string | null {
  if (!snapshot) return 'no snapshot';
  if (!snapshot.perps.complete) return `a source has no copy (${snapshot.reasons.join(', ')})`;
  if (snapshot.status !== 'ok') return `snapshot is ${snapshot.status} (${snapshot.reasons.join(', ')})`;
  return null;
}

/**
 * The samples of the Overview's total 24 h volume and total open interest, from
 * the same rows the page shows (`snapshot.perps`), so the series and the page
 * cannot disagree. Nothing is sampled when the snapshot is not whole: a total
 * of the native markets alone, written as the total, would show tomorrow as a
 * fake drop. `skipped` says why, for one log line.
 */
export function overviewSamples(snapshot: PerpsSnapshot | null, now: number): { samples: OverviewSample[]; skipped: string | null } {
  const unfit = snapshotUnfitReason(snapshot);
  if (snapshot === null || unfit !== null) return { samples: [], skipped: unfit };
  const { volumeUsd, oiUsd } = snapshot.perps.totals;
  const samples: OverviewSample[] = [];
  const add = (metric: MetricKey, parts: { total: number | null; native: number | null; hip3: number | null }): void => {
    if (parts.total === null || parts.native === null || parts.hip3 === null || !(parts.total > 0)) return;
    samples.push({ metric, value: parts.total, meta: { native: parts.native, hip3: parts.hip3, sampledAt: now } });
  };
  add(METRIC.PERPS_OV_VOLUME_24H, volumeUsd);
  add(METRIC.PERPS_OV_OI, oiUsd);
  return { samples, skipped: samples.length === 2 ? null : 'a total is missing' };
}
