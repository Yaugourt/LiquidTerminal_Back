import { PM_CAPS, PM_HISTORY_STALE_AFTER_MS, PM_RATE_CURVE } from '../../constants/portfolio-margin';
import type { PmHistory, PmHistoryPoint } from '../../contracts/portfolio-margin/history';
import type { PmReserveRow } from '../../contracts/portfolio-margin/overview';
import { PM_REASON } from '../../contracts/portfolio-margin/status';
import { blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';

/*
 * The block of `GET /portfolio-margin/history`, built from one read of the reserve's samples. Pure: no I/O, no clock but
 * the one given.
 */

/** One sample as the relay answers it: every figure a decimal string. */
export interface PmRawHistoryRow {
  time: number;
  utilization: string;
  oraclePx: string;
  totalSupplied: string;
  totalBorrowed: string;
  borrowYearlyRate: string;
  supplyYearlyRate: string;
}

/** The samples of a reserve as read, and when. */
export interface PmHistoryRead {
  rows: PmRawHistoryRow[];
  readAt: number;
}

/** A sample whose figures are not all numbers is left out rather than drawn as 0. */
export function historyPoints(rows: readonly PmRawHistoryRow[]): PmHistoryPoint[] {
  const points: PmHistoryPoint[] = [];
  for (const row of rows) {
    const figures = [row.utilization, row.borrowYearlyRate, row.supplyYearlyRate, row.totalSupplied, row.totalBorrowed].map(Number);
    if (!Number.isInteger(row.time) || figures.some((value) => !Number.isFinite(value))) continue;
    const [utilization, borrowRate, supplyRate, supplied, borrowed] = figures;
    const px = Number(row.oraclePx);
    points.push({ t: row.time, utilization, borrowRate, supplyRate, supplied, borrowed, oraclePx: Number.isFinite(px) && px > 0 ? px : null });
  }
  return points.sort((a, b) => a.t - b.t);
}

export function historyPart(read: PmHistoryRead | null, now: number): Part {
  if (!read) return missingPart(PM_REASON.HISTORY_NO_READ);
  const status = ageStatus(read.readAt, now, PM_HISTORY_STALE_AFTER_MS);
  return { status, readAt: read.readAt, source: ['hypedexer'], reasons: status === 'stale' ? [PM_REASON.HISTORY_STALE] : [] };
}

/**
 * The history of one reserve: its samples, the global caps of the documentation, and for a lent reserve the
 * utilization where the documentation's rate curve starts to climb. A collateral reserve has no borrow side, so its
 * rates are drawn by nobody: the samples keep them, the page does not draw them.
 */
export function buildPmHistory(reserve: Pick<PmReserveRow, 'token' | 'name' | 'role'>, read: PmHistoryRead | null, now: number): PmHistory {
  const caps = PM_CAPS.find((entry) => entry.token === reserve.token);
  return {
    token: reserve.token,
    name: reserve.name,
    role: reserve.role,
    history: blockNeedingAll([historyPart(read, now)], () => ({
      points: historyPoints(required(read).rows),
      caps: { supply: caps?.supply.global ?? null, borrow: caps?.borrow?.global ?? null },
      kink: reserve.role === 'lent' ? PM_RATE_CURVE.kink : null,
    })),
  };
}
