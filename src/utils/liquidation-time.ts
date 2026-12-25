import { logDeduplicator } from './logDeduplicator';

/**
 * The provider sometimes sends a liquidation whose `time_ms` AND `mark_px` are
 * each multiplied by the same small whole number N (it looks like a sum over N
 * sub-rows): `time_ms` lands in 2083, 2139 or 2252 while the ISO `time` (UTC,
 * second precision, no zone designator) stays right. Such rows were stored in
 * the future, counted in every "since X" window, and carried a mark price N
 * times too high.
 */

/** Largest multiple seen or plausible; beyond it a mismatch is not repaired by division. */
const MAX_MULTIPLE = 10;
/** `time_ms` agrees with the ISO time when it is within the ISO time's second. */
const SAME_SECOND_MS = 1000;
/** A mark price is trusted next to the fill price when they are within 10 %. */
const MARK_FILL_TOLERANCE = 0.1;
/** At most one log line per minute: a bad provider hour must not flood the logs. */
const LOG_INTERVAL_MS = 60_000;
/** A liquidation dated this far ahead of our clock is not a clock difference: it is a bad row. */
export const FUTURE_TOLERANCE_MS = 5 * 60_000;

export interface RepairedLiquidationFigures {
  timeMs: number;
  markPx: number;
  /** The whole number the time was divided by, or null when it was not a multiple. */
  multiple: number | null;
}

/** The fields of a liquidation row the repair reads (REST and WebSocket rows both have them). */
export interface RepairableLiquidation {
  tid: number;
  coin: string;
  time: string;
  time_ms: number;
  mark_px: number;
  fill_px_vwap: number | null;
}

/** The ISO `time` in ms, or null when absent or unparseable. A zone-less time is UTC. */
export function isoTimeMs(time: unknown): number | null {
  if (typeof time !== 'string' || time.length === 0) return null;
  const iso = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(time) ? time : `${time}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The whole number N (2 to 10) for which `timeMs / N` agrees with `isoMs` to the
 * second, else null. At most one N can agree: the candidates are far apart.
 */
export function timeMultiple(timeMs: number, isoMs: number): number | null {
  for (let n = 2; n <= MAX_MULTIPLE; n++) {
    if (Math.abs(Math.floor(timeMs / n) - isoMs) < SAME_SECOND_MS) return n;
  }
  return null;
}

/**
 * The mark price once divided by `multiple`, but only when that leaves it
 * within 10 % of the fill price and the undivided one is not: never a guess.
 * Without a usable fill price the mark price is left alone.
 */
export function markPxAfterMultiple(markPx: number, fillPxVwap: number | null, multiple: number): number {
  if (fillPxVwap === null || !Number.isFinite(fillPxVwap) || fillPxVwap <= 0) return markPx;
  if (!Number.isFinite(markPx)) return markPx;
  const near = (px: number): boolean => Math.abs(px / fillPxVwap - 1) <= MARK_FILL_TOLERANCE;
  const divided = markPx / multiple;
  return near(divided) && !near(markPx) ? divided : markPx;
}

/**
 * Repairs a row's time and mark price from its ISO `time`.
 *
 * - `time_ms` that agrees with `time` to the second is kept (it carries the milliseconds).
 * - A multiple of 2 to 10 that agrees once divided is divided (the multiplication
 *   is exact, so the milliseconds survive), and `mark_px` follows by the rule of
 *   markPxAfterMultiple().
 * - Any other mismatch falls back to `time` (second precision); `mark_px` is left alone.
 * - Without a usable `time`, nothing is changed.
 */
export function repairMultipliedFigures(
  time: unknown,
  timeMs: number,
  markPx: number,
  fillPxVwap: number | null
): RepairedLiquidationFigures {
  const isoMs = isoTimeMs(time);
  if (isoMs === null || Math.abs(timeMs - isoMs) < SAME_SECOND_MS) {
    return { timeMs, markPx, multiple: null };
  }
  const multiple = timeMultiple(timeMs, isoMs);
  if (multiple === null) return { timeMs: isoMs, markPx, multiple: null };
  return {
    timeMs: Math.floor(timeMs / multiple),
    markPx: markPxAfterMultiple(markPx, fillPxVwap, multiple),
    multiple,
  };
}

/**
 * Whether a time is further ahead of `now` than a clock difference explains.
 * The repair above handles the multiplied rows we know; this is the net under
 * it for any other row that would otherwise be stored in the future.
 */
export function isDatedInFuture(timeMs: number, now: number = Date.now()): boolean {
  return timeMs > now + FUTURE_TOLERANCE_MS;
}

let lastLoggedAt = 0;

/**
 * The row with its time and mark price repaired (the same object when nothing
 * changed). Logs a multiple it repaired, at most once a minute.
 */
export function repairLiquidation<T extends RepairableLiquidation>(liq: T): T {
  const repaired = repairMultipliedFigures(liq.time, liq.time_ms, liq.mark_px, liq.fill_px_vwap);
  if (repaired.timeMs === liq.time_ms && repaired.markPx === liq.mark_px) return liq;
  const now = Date.now();
  if (repaired.multiple !== null && now - lastLoggedAt >= LOG_INTERVAL_MS) {
    lastLoggedAt = now;
    logDeduplicator.warn('Liquidation with a multiplied time and mark price repaired', {
      coin: liq.coin,
      tid: liq.tid,
      multiple: repaired.multiple,
    });
  }
  return { ...liq, time_ms: repaired.timeMs, mark_px: repaired.markPx };
}

/** A liquidation dated this far ahead of our clock is not a clock difference: it is a bad row. */
export const FUTURE_TOLERANCE_MS = 5 * 60_000;

/**
 * Whether a time is further ahead of `now` than a clock difference explains.
 * The repair above handles the multiplied rows we know; this is the net under
 * it for any other row that would otherwise be stored in the future.
 */
export function isDatedInFuture(timeMs: number, now: number = Date.now()): boolean {
  return timeMs > now + FUTURE_TOLERANCE_MS;
}
