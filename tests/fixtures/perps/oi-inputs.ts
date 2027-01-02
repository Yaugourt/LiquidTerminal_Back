import { OI_SIZE_CLASSES } from '../../../src/constants/perps.oi';
import type { OiSamples } from '../../../src/contracts/perps/oi';
import type { GroupHour, MarketHour, OiSampleRow } from '../../../src/repositories/prisma/perp-market-hourly.repository';
import { buildOiSamples, oiSampleHours } from '../../../src/services/perps/perps.oi';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { FUNDING_AT, fullSnapshot, handSnapshot, hourOf, market } from './funding-inputs';

/**
 * Inputs of the Open interest tab. The market side is the mockup's reading of 2026-11-21 (354 markets, the
 * one every Overview test starts from) or markets made by hand; the table side is made by hand or synthetic.
 */

export const HOUR_MS = 3_600_000;
/** The moment the recorded market figures are as of. */
export const OI_AT = FUNDING_AT;
export { fullSnapshot, handSnapshot, hourOf, market };
export type { PerpsSnapshot };

/** The hour in progress at `OI_AT`. */
export const TO_HOUR = hourOf(OI_AT);

/**
 * Samples made by hand. `at` maps an hour offset from the hour in progress (-24 is a day before it) to the
 * open interest each market had at that label; an hour of the look-back list with no entry has no figure.
 * `books` gives the units and mark price at an offset; without it they are not stored.
 */
export function samplesBy(markets: Array<{ market: string; dex?: string; at: Record<number, number | null>; books?: Record<number, [units: number | null, markPx: number | null]> }>, toHour: number = TO_HOUR, readAtMs: number = OI_AT - 30_000): OiSamples {
  const rows: OiSampleRow[] = [];
  for (const entry of markets) {
    for (const [offset, oiUsd] of Object.entries(entry.at)) {
      const [oiUnits, markPx] = entry.books?.[Number(offset)] ?? [null, null];
      if (oiUsd !== null) rows.push({ market: entry.market, dex: entry.dex ?? '', hourMs: toHour + Number(offset) * HOUR_MS, oiUsd, oiUnits, markPx });
    }
  }
  return buildOiSamples(rows, toHour, readAtMs);
}

/** A repeatable pseudo-random number in [0, 1) from a market and an hour: the same input always gives the same figure. */
function noise(market: string, hourMs: number): number {
  let hash = 2166136261;
  for (const char of `${market}|${hourMs}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return ((hash >>> 0) % 10_000) / 10_000;
}

/** One row of the hourly table as the open interest reads see it. */
export interface TableRow {
  market: string;
  dex: string;
  hourMs: number;
  oiUsd: number;
  volume24hUsd: number;
  oiUnits: number;
  markPx: number;
}

/**
 * SYNTHETIC rows of the hourly table, made up: the markets of a snapshot over the `days` days of closed hours
 * before `toHour` (and the hour in progress), each market's open interest wandering around its current value
 * (a slow wave and a daily rhythm, 30 % lower at the start of the span), about 3 % of a market's hours
 * missing and, if `blackout` is given, every market missing for those hours (an outage of the sampler).
 * Nothing here is a reading.
 */
export function syntheticTable(snapshot: PerpsSnapshot, options: { days: number; toHour?: number; blackout?: number[]; listedFromHour?: Record<string, number> }): TableRow[] {
  const toHour = options.toHour ?? TO_HOUR;
  const from = toHour - (options.days * 24 - 1) * HOUR_MS;
  const blackout = new Set(options.blackout ?? []);
  const rows: TableRow[] = [];
  for (const row of snapshot.perps.rows) {
    if (row.oiUsd === null || row.markPx === null) continue;
    const listedFrom = options.listedFromHour?.[row.id] ?? from;
    for (let hourMs = from; hourMs <= toHour; hourMs += HOUR_MS) {
      if (hourMs < listedFrom || blackout.has(hourMs) || noise(row.id, hourMs) < 0.03) continue;
      const progress = (hourMs - from) / Math.max(toHour - from, 1);
      const factor = (0.7 + 0.3 * progress) * (1 + 0.04 * Math.sin(hourMs / HOUR_MS / 7) + 0.02 * Math.sin(hourMs / HOUR_MS / 24));
      const oiUsd = Math.round(row.oiUsd * factor * 100) / 100;
      rows.push({
        market: row.id,
        dex: row.dex ?? '',
        hourMs,
        oiUsd,
        volume24hUsd: Math.round((row.volume24hUsd ?? 0) * (0.9 + 0.2 * noise(row.id, hourMs + 1)) * 100) / 100,
        oiUnits: oiUsd / row.markPx,
        markPx: row.markPx,
      });
    }
  }
  return rows;
}

/** The rows `readOiSamples` answers for `toHour`: the table's rows at the look-back hours. */
export const sampleRowsOf = (rows: readonly TableRow[], toHour: number = TO_HOUR): OiSampleRow[] => {
  const wanted = new Set(oiSampleHours(toHour));
  return rows
    .filter((row) => wanted.has(row.hourMs))
    .map((row) => ({ market: row.market, dex: row.dex, hourMs: row.hourMs, oiUsd: row.oiUsd, oiUnits: row.oiUnits, markPx: row.markPx }));
};

const emptySums = () => ({ markets: 0, oiMarkets: 0, oiUsd: null as number | null, volumeMarkets: 0, volume24hUsd: null as number | null });

/** What `readGroupHours` answers, worked out in memory: the sums per hour for all, native and HIP-3 markets. */
export function groupHoursOf(rows: readonly TableRow[], from: number, to: number): GroupHour[] {
  const byHour = new Map<number, GroupHour>();
  for (const row of rows) {
    if (row.hourMs < from || row.hourMs > to) continue;
    let hour = byHour.get(row.hourMs);
    if (!hour) {
      hour = { hourMs: row.hourMs, all: emptySums(), native: emptySums(), hip3: emptySums() };
      byHour.set(row.hourMs, hour);
    }
    for (const sums of [hour.all, row.dex === '' ? hour.native : hour.hip3]) {
      sums.markets++;
      sums.oiMarkets++;
      sums.oiUsd = (sums.oiUsd ?? 0) + row.oiUsd;
      sums.volumeMarkets++;
      sums.volume24hUsd = (sums.volume24hUsd ?? 0) + row.volume24hUsd;
    }
  }
  return [...byHour.values()].sort((a, b) => a.hourMs - b.hourMs);
}

/** What `readMarketHours` answers, worked out in memory. */
export const marketHoursOf = (rows: readonly TableRow[], id: string, from: number, to: number): MarketHour[] =>
  rows
    .filter((row) => row.market === id && row.hourMs >= from && row.hourMs <= to)
    .sort((a, b) => a.hourMs - b.hourMs)
    .map((row) => ({
      hourMs: row.hourMs,
      markPx: row.markPx,
      oiUnits: row.oiUnits,
      oiUsd: row.oiUsd,
      volume24hUsd: row.volume24hUsd,
      fundingSampled: null,
      fundingPaid: null,
      sampledAt: row.hourMs + 55 * 60_000,
      source: 'snapshot',
    }));

/** The key of the size class an open interest falls in, as the builder names them. */
export const sizeClassOf = (oiUsd: number): string => (OI_SIZE_CLASSES.find((cls) => oiUsd >= cls.minUsd) as { key: string }).key;
