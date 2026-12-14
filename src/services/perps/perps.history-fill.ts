import { FUNDING_FILL_DEFAULT_DAYS, OI_FILL_DEFAULT_DAYS } from '../../constants/perps.history-fill';
import type { HistoryFill, HistoryFillKind } from '../../contracts/perps/history-fill';
import type { PerpsRows } from '../../contracts/perps/market-rows';
import { HOUR_MS } from './perps.history';
import { byOiThenId } from './perps.rows';

/*
 * What the two start-up fills of the hourly table share, without any I/O: which markets they cover and in which
 * order, which hours of a market are still missing, how a long span is cut into calls, and what the status they
 * report says before any run has. The runner is `perps.history-fill.runner.ts`.
 */

/** A market a fill reads for. `id` is the one the market list and the table use (`BTC`, `xyz:SOXL`). */
export interface FillMarket {
  id: string;
  /** Empty for a native market. */
  dex: string;
  oiUsd: number | null;
}

/** The tradable markets of the snapshot, the largest open interest first (ties by id): the panels that show the largest markets fill first. */
export function fillMarkets(perps: PerpsRows): FillMarket[] {
  return [...perps.rows].sort(byOiThenId).map((row) => ({ id: row.id, dex: row.dex ?? '', oiUsd: row.oiUsd }));
}

/** A run of hours of one market, both ends hour labels (epoch ms), inclusive. */
export interface HourSpan {
  firstHour: number;
  lastHour: number;
}

/** The first hour of a window of `days` days that ends with `lastHour`. */
export const fillWindowStart = (lastHour: number, days: number): number => lastHour - (days * 24 - 1) * HOUR_MS;

/**
 * From the oldest to the newest hour of `[firstHour, lastHour]` that is NOT in `presentHours`; null when every hour is there.
 * The span may hold hours that are present (a gap in the middle): the read covers them and the write leaves them alone.
 */
export function missingSpan(presentHours: readonly number[] | undefined, firstHour: number, lastHour: number): HourSpan | null {
  const present = new Set(presentHours ?? []);
  let oldest: number | null = null;
  let newest: number | null = null;
  for (let hour = firstHour; hour <= lastHour; hour += HOUR_MS) {
    if (present.has(hour)) continue;
    oldest ??= hour;
    newest = hour;
  }
  return oldest === null || newest === null ? null : { firstHour: oldest, lastHour: newest };
}

/** The span cut into runs of at most `maxHours` hours, oldest first (a call that asks for more than the upstream answers would lose rows). */
export function chunkSpan(span: HourSpan, maxHours: number): HourSpan[] {
  const chunks: HourSpan[] = [];
  for (let first = span.firstHour; first <= span.lastHour; first += maxHours * HOUR_MS) {
    chunks.push({ firstHour: first, lastHour: Math.min(first + (maxHours - 1) * HOUR_MS, span.lastHour) });
  }
  return chunks;
}

/** What a page says about a fill that is switched off. */
export const historyFillOff = (kind: HistoryFillKind, depthDays: number): HistoryFill => ({
  kind,
  state: 'off',
  marketsDone: 0,
  marketsTotal: 0,
  marketsFailed: 0,
  depthDays,
  startedAt: null,
  updatedAt: null,
});

/** What a page says about a fill that is switched on and has reported nothing (yet, or any more: a status that was not renewed has expired). */
export const historyFillWaiting = (kind: HistoryFillKind, depthDays: number): HistoryFill => ({ ...historyFillOff(kind, depthDays), state: 'waiting' });

/**
 * What a builder says when its caller gave no status: the fill is off. The services always pass the real status
 * (`HistoryFillReader`); these stand in for a builder called on its own.
 */
export const NO_FUNDING_FILL: HistoryFill = historyFillOff('funding', FUNDING_FILL_DEFAULT_DAYS);
export const NO_OI_FILL: HistoryFill = historyFillOff('oi', OI_FILL_DEFAULT_DAYS);
