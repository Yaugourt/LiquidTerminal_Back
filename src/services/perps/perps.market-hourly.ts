import {
  MARKET_DEX_MAX_LENGTH,
  MARKET_ID_MAX_LENGTH,
} from '../../constants/perps.market-hourly';
import type { HourlyCoverage, HourlyGap } from '../../contracts/perps/hourly';
import { HOUR_MS, snapshotUnfitReason } from './perps.history';
import type { PerpsSnapshot } from './perps.snapshot.service';

/*
 * The hourly table of the Perpetuals markets, without any I/O: what a snapshot
 * gives the sampler to write, and the bookkeeping of missing hours that the
 * history routes will need. The statements are in
 * `src/repositories/prisma/perp-market-hourly.repository.ts`.
 *
 * What an hour's row stands for. The sampler runs every 5 minutes and rewrites
 * the row of the current hour each time, so the row labelled `hh:00` holds the
 * last good sample of that hour (read at about `hh:55`, `sampledAt` says when),
 * which is the state of the market at the end of the hour, not at its start.
 */

/** One market's state at one sample: the columns the sampler owns. `null` is a figure the market did not have, never 0. */
export interface MarketHourSample {
  market: string;
  /** Empty for a native market. */
  dex: string;
  markPx: number | null;
  /** Open interest in the market's own unit. */
  oiUnits: number | null;
  oiUsd: number | null;
  volume24hUsd: number | null;
  /** The context's funding rate at the sample, a fraction per hour. */
  fundingSampled: number | null;
}

/** Everything one pass of the sampler writes: one hour, one moment, every market of the snapshot. */
export interface MarketHourBatch {
  hourStart: number;
  sampledAt: number;
  rows: MarketHourSample[];
}

/** Start of the UTC hour that holds `ms`, epoch ms. Epoch arithmetic only: no time zone is involved. */
export function hourStartOf(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

/**
 * What to write for the hour `now` falls in, from the snapshot the Overview is built from.
 *
 * Nothing is written (`batch` is null, `skipped` says why) unless the snapshot is whole and
 * `ok`: a partial or stale snapshot would write a native-only hour that looks like a fall,
 * or the previous hour's figures again. That hour is then a missing hour, and stays one.
 * A market with no figure at all is left out (an empty row would count as "present"), one
 * whose id or DEX does not fit its column is left out and counted in `dropped`, and a
 * market listed twice keeps its last entry.
 */
export function marketHourBatch(snapshot: PerpsSnapshot | null, now: number): { batch: MarketHourBatch | null; skipped: string | null; dropped: number } {
  const unfit = snapshotUnfitReason(snapshot);
  if (snapshot === null || unfit !== null) return { batch: null, skipped: unfit, dropped: 0 };

  const byMarket = new Map<string, MarketHourSample>();
  let dropped = 0;
  for (const row of snapshot.perps.rows) {
    const dex = row.dex ?? '';
    if (row.id.length > MARKET_ID_MAX_LENGTH || dex.length > MARKET_DEX_MAX_LENGTH) {
      dropped++;
      continue;
    }
    const sample: MarketHourSample = {
      market: row.id,
      dex,
      markPx: row.markPx,
      oiUnits: row.oiUsd !== null && row.markPx !== null && row.markPx > 0 ? row.oiUsd / row.markPx : null,
      oiUsd: row.oiUsd,
      volume24hUsd: row.volume24hUsd,
      fundingSampled: row.fundingRate,
    };
    if (sample.markPx === null && sample.oiUsd === null && sample.volume24hUsd === null && sample.fundingSampled === null) continue;
    byMarket.set(sample.market, sample);
  }
  if (byMarket.size === 0) return { batch: null, skipped: 'the snapshot has no market with a figure', dropped };
  return { batch: { hourStart: hourStartOf(now), sampledAt: now, rows: [...byMarket.values()] }, skipped: null, dropped };
}

/**
 * A run of missing hours: `fromMs` is the start of the first missing hour and `toMs` the start of the
 * last one, both inclusive. The figure before `fromMs` and the one after `toMs` are present (or are the
 * ends of the window), so a chart draws the break between the hour before and the hour after.
 */
export interface HourRange {
  fromMs: number;
  toMs: number;
}

/**
 * The hours of the window `[fromHour, toHour]` (both inclusive, rounded inwards to whole hours) that
 * have no row, as runs of consecutive hours, oldest first. A window with no row at all is one run.
 *
 * `presentHours` are the start times of the hours that have a row, in any order, repeated or outside
 * the window: they are ignored where they do not apply. An hour is missing or present, never "zero".
 * An empty window (no whole hour inside, or `toHour` before `fromHour`) has no missing hour.
 */
export function missingHourRanges(presentHours: Iterable<number>, fromHour: number, toHour: number): HourRange[] {
  const first = Math.ceil(fromHour / HOUR_MS) * HOUR_MS;
  const last = hourStartOf(toHour);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return [];

  const present = new Set<number>();
  for (const hour of presentHours) if (hour >= first && hour <= last) present.add(hour);

  const ranges: HourRange[] = [];
  let open: HourRange | null = null;
  for (let hour = first; hour <= last; hour += HOUR_MS) {
    if (present.has(hour)) {
      open = null;
    } else if (open) {
      open.toMs = hour;
    } else {
      open = { fromMs: hour, toMs: hour };
      ranges.push(open);
    }
  }
  return ranges;
}

/** The last hour of a history window: the latest closed UTC hour. The hour in progress is the present, which the live routes serve. */
export const lastClosedHour = (now: number): number => hourStartOf(now) - HOUR_MS;

/** The first hour of a window of `hours` hours that ends with `lastHour`. */
export const windowStart = (lastHour: number, hours: number): number => lastHour - (hours - 1) * HOUR_MS;

/**
 * The gaps and the coverage of a window of `hours` hours ending with `lastHour`, from the hours that have a
 * figure (any order, outside the window ignored).
 *
 * `gaps` are the runs of hours without a figure AFTER the first hour that has one; the hours before it are not
 * missing, the table did not exist then, and `coverage.firstHourMs` says where it starts.
 */
export function hourlyGaps(presentHours: Iterable<number>, lastHour: number, hours: number): { gaps: HourlyGap[]; coverage: HourlyCoverage } {
  const first = windowStart(lastHour, hours);
  const present = [...new Set(presentHours)].filter((hour) => hour >= first && hour <= lastHour).sort((a, b) => a - b);
  const start = present[0] ?? null;
  const gaps: HourlyGap[] = start === null ? [] : missingHourRanges(present, start, lastHour);
  return {
    gaps,
    coverage: {
      firstHourMs: start,
      lastHourMs: present[present.length - 1] ?? null,
      hours,
      present: present.length,
      missingHours: gaps.reduce((sum, gap) => sum + (gap.toMs - gap.fromMs) / HOUR_MS + 1, 0),
    },
  };
}
