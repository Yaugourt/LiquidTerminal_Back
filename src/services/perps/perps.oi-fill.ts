import { OI_FILL_MIN_USD } from '../../constants/perps.history-fill';
import type { OiFillRow } from '../../repositories/prisma/perp-market-hourly.repository';
import { HOUR_MS } from './perps.history';
import type { FillMarket, HourSpan } from './perps.history-fill';
import { hourStartOf } from './perps.market-hourly';

/*
 * The hourly open interest of a market from the data provider's samples (about one every 30 seconds), without any I/O.
 *
 * The provider's `openInterest` is in the market's own unit and each sample carries the mark price, so a sample's
 * dollars are `openInterest x markPx`. About 6 % of the samples of the native markets are an artefact: a row of all
 * zeros. The rule for an hour (the product owner's: "the median per hour, leaving out the values under 1,000"):
 *
 *  1. A sample with no open interest, no mark price or a figure that is not a number is not a sample (the artefact).
 *  2. Of the others, those under `OI_FILL_MIN_USD` dollars are left out WHEN the hour also has a sample at or above it:
 *     an hour of a large market is not pulled down by a stray small reading.
 *  3. When every sample of the hour is under the floor, the market really is small: the median of them is kept, so a
 *     market whose open interest is a few hundred dollars is not erased.
 *  4. The hour's value is the median of what is left (the mean of the two middle ones for an even count); the hour has no
 *     row when nothing is left. Its units and mark price are medians of the same samples; its 24 h volume and
 *     `sampled_at` are those of the last of them (a rolling figure stands for the end of the hour, like the sampler's).
 */

/** One sample of the provider, with the figures that can be used. */
export interface OiSample {
  time: number;
  units: number;
  mark: number;
  volume: number | null;
}

/** The figures of an answer: the usable samples and how many rows were not. */
export interface ParsedOiSamples {
  samples: OiSample[];
  invalid: number;
}

const asNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

/**
 * The samples of one `openInterestHistory` answer (`{ coin, history: [...] }`). Throws when the answer is not that shape or
 * names another market (the call is then a failure, not an empty answer); a row that is not a sample is left out and counted.
 */
export function parseOiSamples(payload: unknown, market: string): ParsedOiSamples {
  const body = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : null;
  if (body === null || !Array.isArray(body.history)) throw new Error('Unexpected openInterestHistory payload');
  if (typeof body.coin === 'string' && body.coin.toLowerCase() !== market.toLowerCase()) throw new Error(`The provider answered another market (${body.coin}) for ${market}`);
  const samples: OiSample[] = [];
  let invalid = 0;
  for (const row of body.history as unknown[]) {
    const fields = typeof row === 'object' && row !== null ? (row as Record<string, unknown>) : {};
    const time = asNumber(fields.time);
    const units = asNumber(fields.openInterest);
    const mark = asNumber(fields.markPx);
    if (time === null || units === null || mark === null) {
      invalid++;
      continue;
    }
    samples.push({ time, units, mark, volume: asNumber(fields.dayNtlVlm) });
  }
  return { samples, invalid };
}

/** The median of a list that has at least one value: the middle one, or the mean of the two middle ones. */
export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** What the rule did, for a log line and the tests. */
export interface OiHourCounts {
  /** Distinct samples inside the span's hours. */
  samples: number;
  /** Samples that were not samples (no open interest or no mark price). */
  artefacts: number;
  /** Samples under the floor left out of an hour that had one above it. */
  small: number;
  /** Hours with a value, and hours of the span with none. */
  hours: number;
  empty: number;
}

/**
 * The rows for the hours of `span` that have usable samples, oldest first (an hour with none has no row: never a copy of a
 * neighbour, never a zero). `samples` may come in any order, hold duplicates (pages that overlap) and samples outside the span.
 */
export function oiHourRows(market: FillMarket, samples: readonly OiSample[], span: HourSpan, source: string): { rows: OiFillRow[]; counts: OiHourCounts } {
  const byTime = new Map<number, OiSample>();
  for (const sample of samples) if (sample.time >= span.firstHour && sample.time < span.lastHour + HOUR_MS) byTime.set(sample.time, sample);
  const byHour = new Map<number, OiSample[]>();
  for (const sample of byTime.values()) {
    const hour = hourStartOf(sample.time);
    const bucket = byHour.get(hour);
    if (bucket) bucket.push(sample);
    else byHour.set(hour, [sample]);
  }

  const counts: OiHourCounts = { samples: byTime.size, artefacts: 0, small: 0, hours: 0, empty: 0 };
  const rows: OiFillRow[] = [];
  for (let hour = span.firstHour; hour <= span.lastHour; hour += HOUR_MS) {
    const inHour = (byHour.get(hour) ?? []).sort((a, b) => a.time - b.time);
    const usable = inHour.filter((sample) => sample.units > 0 && sample.mark > 0);
    counts.artefacts += inHour.length - usable.length;
    const large = usable.filter((sample) => sample.units * sample.mark >= OI_FILL_MIN_USD);
    const kept = large.length > 0 ? large : usable;
    counts.small += usable.length - kept.length;
    if (kept.length === 0) {
      counts.empty++;
      continue;
    }
    const last = kept[kept.length - 1];
    rows.push({
      market: market.id,
      dex: market.dex,
      hourMs: hour,
      markPx: median(kept.map((sample) => sample.mark)),
      oiUnits: median(kept.map((sample) => sample.units)),
      oiUsd: median(kept.map((sample) => sample.units * sample.mark)),
      volume24hUsd: last.volume,
      sampledAtMs: last.time,
      source,
    });
    counts.hours++;
  }
  return { rows, counts };
}
