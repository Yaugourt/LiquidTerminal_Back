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
 *
 * THE HOUR CONVENTION (one rule, here). A row labelled `H` describes the hour from H to H+1:
 * - `funding_sampled` is the rate read near the end of that hour (about `H:55`): the rate the payment at
 *   `H+1` is about to apply;
 * - `funding_paid` is the rate of the payment made at `H+1:00`, which Hyperliquid stamps a few milliseconds
 *   after the hour (0 to 147 ms on the 28,840 payments of the 2026-12-08 reading). `paidHourOf` turns a payment's time into the
 *   label of its row.
 * So a sampled and a paid figure of one label describe the same period, and a window of closed hours ends
 * with the hour whose payment has just been made. The Overview's funding series labels a point by its
 * payment's own hour (`floor(T)`, one hour after this label): it is a different axis and is left as it is.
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
 * The label of the table row a funding payment belongs to: the hour that ENDS at the payment, so
 * `floor(T to the hour) - 1 h`. A payment stamped 39 ms after 06:00 belongs to the row 05:00; one stamped
 * exactly at 06:00 does too. (No payment stamped before its hour has been seen: it would land one row early.)
 */
export const paidHourOf = (paymentMs: number): number => hourStartOf(paymentMs) - HOUR_MS;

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
 * The steps of the window `[fromMs, toMs]` (both inclusive, rounded inwards to whole steps of `stepMs`) that have no
 * entry, as runs of consecutive steps, oldest first. A window with no entry at all is one run. The same rule serves
 * hours and UTC days (`stepMs` is `DAY_MS`): the HIP-3 history reads its days with it.
 *
 * `presentSteps` are the start times of the steps that have an entry, in any order, repeated or outside the window:
 * they are ignored where they do not apply. A step is missing or present, never "zero". An empty window (no whole
 * step inside, or `toMs` before `fromMs`) has no missing step.
 */
export function missingRanges(presentSteps: Iterable<number>, fromMs: number, toMs: number, stepMs: number): HourRange[] {
  const first = Math.ceil(fromMs / stepMs) * stepMs;
  const last = Math.floor(toMs / stepMs) * stepMs;
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return [];

  const present = new Set<number>();
  for (const step of presentSteps) if (step >= first && step <= last) present.add(step);

  const ranges: HourRange[] = [];
  let open: HourRange | null = null;
  for (let step = first; step <= last; step += stepMs) {
    if (present.has(step)) {
      open = null;
    } else if (open) {
      open.toMs = step;
    } else {
      open = { fromMs: step, toMs: step };
      ranges.push(open);
    }
  }
  return ranges;
}

/**
 * The hours of the window `[fromHour, toHour]` (both inclusive, rounded inwards to whole hours) that
 * have no row, as runs of consecutive hours, oldest first. A window with no row at all is one run.
 *
 * `presentHours` are the start times of the hours that have a row, in any order, repeated or outside
 * the window: they are ignored where they do not apply. An hour is missing or present, never "zero".
 * An empty window (no whole hour inside, or `toHour` before `fromHour`) has no missing hour.
 */
export const missingHourRanges = (presentHours: Iterable<number>, fromHour: number, toHour: number): HourRange[] => missingRanges(presentHours, fromHour, toHour, HOUR_MS);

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
