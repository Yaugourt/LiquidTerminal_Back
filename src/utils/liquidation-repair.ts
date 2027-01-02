import { isoTimeMs, markPxAfterMultiple, timeMultiple } from './liquidation-time';

/**
 * Pure decision logic for scripts/repair-future-liquidations.ts.
 *
 * Rows stored before the repair on arrival existed (repairLiquidation) carry a
 * `time_ms` and a `mark_px` multiplied by a whole number N. Kept free of any DB
 * import so it is unit-testable.
 */

const DAY_MS = 86_400_000;
/** No liquidation of this platform is older than that: a candidate time before it is no candidate. */
const EARLIEST_LIQUIDATION_MS = Date.UTC(2025, 0, 1);
const MIN_MULTIPLE = 2;
const MAX_MULTIPLE = 10;

/** The columns of a stored row the decision reads. */
export interface StoredLiquidation {
  tid: number;
  coin: string;
  timeMs: number;
  markPx: number;
  fillPxVwap: number | null;
  ingestedAtMs: number;
  /** `raw_data->>'time'`: the provider's ISO time as it was stored, when there is one. */
  rawIsoTime: string | null;
}

export type FutureRowPlan =
  | { kind: 'repair'; multiple: number; timeMs: number; markPx: number; decidedBy: 'iso-time' | 'ingestion-date' }
  | { kind: 'untouched'; reason: string };

/** Whether a stored row is dated later than a day after the moment it was ingested. */
export function isDatedInTheFuture(timeMs: number, ingestedAtMs: number): boolean {
  return timeMs > ingestedAtMs + DAY_MS;
}

/**
 * What to do with a row dated in the future.
 *
 * N is decided by the row's own ISO time when it holds one that is not itself
 * in the future (the same rule as on arrival). Otherwise by the ingestion date:
 * the only N from 2 to 10 for which `timeMs / N` falls before `ingestedAt` and
 * after 2025-01-01. A row for which no single N fits is left untouched.
 * `mark_px` is divided by N under the same rule as on arrival.
 */
export function planFutureRowRepair(row: StoredLiquidation): FutureRowPlan {
  const isoMs = isoTimeMs(row.rawIsoTime);
  if (isoMs !== null && !isDatedInTheFuture(isoMs, row.ingestedAtMs)) {
    const multiple = timeMultiple(row.timeMs, isoMs);
    if (multiple === null) return { kind: 'untouched', reason: 'no multiple of 2 to 10 agrees with its ISO time' };
    return repairBy(row, multiple, 'iso-time');
  }

  const fits: number[] = [];
  for (let n = MIN_MULTIPLE; n <= MAX_MULTIPLE; n++) {
    const candidate = Math.floor(row.timeMs / n);
    if (candidate < row.ingestedAtMs && candidate > EARLIEST_LIQUIDATION_MS) fits.push(n);
  }
  if (fits.length === 0) return { kind: 'untouched', reason: 'no multiple of 2 to 10 gives a time between 2025-01-01 and its ingestion' };
  if (fits.length > 1) return { kind: 'untouched', reason: `ambiguous: ${fits.join(', ')} all fit` };
  return repairBy(row, fits[0], 'ingestion-date');
}

function repairBy(row: StoredLiquidation, multiple: number, decidedBy: 'iso-time' | 'ingestion-date'): FutureRowPlan {
  return {
    kind: 'repair',
    multiple,
    timeMs: Math.floor(row.timeMs / multiple),
    markPx: markPxAfterMultiple(row.markPx, row.fillPxVwap, multiple),
    decidedBy,
  };
}
