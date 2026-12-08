import type { Hip3HistoryRange, Hip3HistoryView } from '../../../src/contracts/hip3/history';
import type { DexHourSums } from '../../../src/repositories/prisma/perp-market-hourly.repository';
import { buildHistoryView, historyWindow } from '../../../src/services/hip3/hip3.history';
import { DAY_MS, HOUR_MS } from '../../../src/services/perps/perps.history';
import { RECORDED_AT } from './overview-inputs';

/**
 * SYNTHETIC rows of the hourly table for the HIP-3 history, made up and shaped on the recorded reading of 2026-12-07
 * (`sections/hip-3/data/derived.json`): ten DEX, with the number of markets each had that day (xyz 128 live, io 22, para
 * 34, mkts 1; the halted ones their listed count). Nothing here is a reading of the table: production has not deployed
 * the sampler. The figures wander smoothly around a base per market, so a day's figure is easy to check by hand.
 */

export interface DexShape {
  dex: string;
  /** Markets with a row each hour while the DEX trades. */
  markets: number;
  /** First and last day (offsets from the day of `now`, 0 is today) that have rows; null `lastDay`: still trading. A DEX with no rows at all has `firstDay: null`. */
  firstDay: number | null;
  lastDay: number | null;
}

/** Ten DEX: four trade the whole time, three halted during the 30 days (no row after), three never had a row (halted before the sampler). */
export const RECORDED_SHAPES: readonly DexShape[] = [
  { dex: 'xyz', markets: 128, firstDay: -30, lastDay: null },
  { dex: 'io', markets: 22, firstDay: -30, lastDay: null },
  { dex: 'para', markets: 34, firstDay: -30, lastDay: null },
  { dex: 'mkts', markets: 1, firstDay: -30, lastDay: null },
  { dex: 'hyna', markets: 25, firstDay: -30, lastDay: -14 },
  { dex: 'vntl', markets: 15, firstDay: -30, lastDay: -21 },
  { dex: 'km', markets: 23, firstDay: -30, lastDay: -9 },
  { dex: 'flx', markets: 16, firstDay: null, lastDay: null },
  { dex: 'abcd', markets: 1, firstDay: null, lastDay: null },
  { dex: 'cash', markets: 17, firstDay: null, lastDay: null },
];

/** A scale per DEX so that xyz is about 98 % of the section, as on 2026-12-07. */
const SCALE: Record<string, number> = { xyz: 1, io: 0.02, para: 0.002, mkts: 0.0002, hyna: 0.01, vntl: 0.004, km: 0.003 };

/** One row of the hourly table, as the history reads see it. */
export interface DexTableRow {
  market: string;
  dex: string;
  hourMs: number;
  oiUsd: number;
  volume24hUsd: number;
}

const marketSeed = (market: number): number => 0.5 + ((market * 7919) % 100) / 100;

/** Open interest of one market of a DEX at an hour: a slow wave around a base, in whole cents. */
export const oiOf = (dex: string, market: number, hourMs: number): number => Math.round(((SCALE[dex] ?? 0.001) * 3e7 * marketSeed(market) * (1 + 0.1 * Math.sin(hourMs / DAY_MS / 3))) * 100) / 100;

/** Rolling 24 h volume of one market at an hour: a weekly rhythm, a little higher at the end of a day, in whole cents. */
export const volumeOf = (dex: string, market: number, hourMs: number): number =>
  Math.round((SCALE[dex] ?? 0.001) * 1.2e7 * marketSeed(market) * (1 + 0.2 * Math.sin(hourMs / DAY_MS / 1.7) + 0.01 * ((hourMs / HOUR_MS) % 24)) * 100) / 100;

export interface TableOptions {
  now?: number;
  shapes?: readonly DexShape[];
  /** Hour labels (epoch ms) for which the sampler wrote nothing at all: an outage. */
  absentHours?: readonly number[];
  /** Whole days (offsets from the day of `now`) with no row at all. */
  absentDays?: readonly number[];
  /** Days (offsets) before which the table holds nothing: the sampler started on that day. */
  startsOnDay?: number;
  /**
   * Make every hour (what the sampler writes, about 1.5 million rows for the ten DEX over 30 days: for a real database)
   * instead of the hours the history reads: the 23:00 label of each day and the hours of today. Unit tests use the
   * default; a read of the history gives the same answer on both.
   */
  everyHour?: boolean;
}

/**
 * Every row the sampler would have written for the shapes, up to the hour of `now` (the hour in progress has its row too).
 * A market is `dex:Mn`. Native markets are not part of the history and are not made.
 */
export function syntheticDexTable(options: TableOptions = {}): DexTableRow[] {
  const { now = RECORDED_AT, shapes = RECORDED_SHAPES, absentHours = [], absentDays = [], startsOnDay, everyHour = false } = options;
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const lastHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const absent = new Set(absentHours);
  const absentOffsets = new Set(absentDays);
  const rows: DexTableRow[] = [];
  for (const shape of shapes) {
    if (shape.firstDay === null) continue;
    const from = today + Math.max(shape.firstDay, startsOnDay ?? shape.firstDay) * DAY_MS;
    const to = shape.lastDay === null ? lastHour : Math.min(today + (shape.lastDay + 1) * DAY_MS - HOUR_MS, lastHour);
    for (let hourMs = from; hourMs <= to; hourMs += HOUR_MS) {
      if (!everyHour && hourMs < today && new Date(hourMs).getUTCHours() !== 23) continue;
      if (absent.has(hourMs) || absentOffsets.has(Math.floor((hourMs - today) / DAY_MS))) continue;
      for (let market = 1; market <= shape.markets; market++) {
        rows.push({ market: `${shape.dex}:M${market}`, dex: shape.dex, hourMs, oiUsd: oiOf(shape.dex, market, hourMs), volume24hUsd: volumeOf(shape.dex, market, hourMs) });
      }
    }
  }
  return rows;
}

/**
 * What `readDexDays(fromDay, toDay)` answers, worked out in memory from the rows: the sums per (hour, DEX) at the
 * 23:00 label of each day before `toDay` and at every hour of `toDay`, oldest hour first, DEX in alphabetical order.
 */
export function dexHourSumsOf(rows: readonly DexTableRow[], fromDay: number, toDay: number): DexHourSums[] {
  const wanted = new Set<number>();
  for (let day = fromDay; day < toDay; day += DAY_MS) wanted.add(day + 23 * HOUR_MS);
  for (let hour = toDay; hour < toDay + DAY_MS; hour += HOUR_MS) wanted.add(hour);
  const sums = new Map<string, DexHourSums>();
  for (const row of rows) {
    if (!wanted.has(row.hourMs)) continue;
    const key = `${row.hourMs}|${row.dex}`;
    let entry = sums.get(key);
    if (!entry) {
      entry = { hourMs: row.hourMs, dex: row.dex, markets: 0, oiMarkets: 0, oiUsd: null, volumeMarkets: 0, volume24hUsd: null };
      sums.set(key, entry);
    }
    entry.markets++;
    entry.oiMarkets++;
    entry.oiUsd = (entry.oiUsd ?? 0) + row.oiUsd;
    entry.volumeMarkets++;
    entry.volume24hUsd = (entry.volume24hUsd ?? 0) + row.volume24hUsd;
  }
  return [...sums.values()].sort((a, b) => a.hourMs - b.hourMs || a.dex.localeCompare(b.dex));
}

/** The first hour of the table (any DEX), epoch ms; null for an empty table. */
export function firstHourOf(rows: readonly DexTableRow[]): number | null {
  let first: number | null = null;
  for (const row of rows) if (first === null || row.hourMs < first) first = row.hourMs;
  return first;
}

/** The view of a range for a table, computed at `now`, as the scheduler would keep it. */
export function viewOf(rows: readonly DexTableRow[], range: Hip3HistoryRange, now: number): Hip3HistoryView {
  const first = firstHourOf(rows);
  const { fromDay, toDay } = historyWindow(range, now, first);
  return buildHistoryView(range, now, first, dexHourSumsOf(rows, fromDay, toDay));
}

/** The recorded reading's view of a range, stamped one minute before `RECORDED_AT` (the moment the services see). */
export const recordedHistoryView = (range: Hip3HistoryRange = '30d', options: TableOptions = {}): Hip3HistoryView => {
  const now = options.now ?? RECORDED_AT - 60_000;
  return viewOf(syntheticDexTable({ ...options, now }), range, now);
};

/** The copy of that view as the scheduler's Redis key holds it (`{ at, value }`), for a fake store. */
export const storedHistoryView = (view: Hip3HistoryView): string => JSON.stringify({ at: view.nowMs, value: view });
