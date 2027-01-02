/**
 * How a liquidation row of the data indexer becomes a row of `raw_liquidations`, for every
 * writer (the live feed, the daily backfill, the bounded re-read): one mapping, one validity
 * rule, so that a row is stored the same way whichever path brought it.
 */
import type { Prisma } from '../../prisma-historical/generated/client';
import type { RawLiquidationCreateInput } from '../types/historical.types';
import type { Liquidation } from '../types/liquidations.types';
import { isDatedInFuture } from './liquidation-time';

/**
 * A row that can be stored. `BigInt(tid)` throws on a fraction, and the columns refuse a
 * missing key. A `liq_dir` of null is valid: directionless rows are the liquidator lists the
 * indexer sends next to a priced liquidation (zero notional), stored as raw data and left out
 * by the stats queries. A time more than a few minutes ahead of our clock is refused: such a row
 * would sit inside every window the stats read.
 */
export function isValidLiquidation(liq: Liquidation): boolean {
  return (
    Number.isInteger(liq.tid) && liq.tid > 0 &&
    Number.isInteger(liq.time_ms) && liq.time_ms > 0 && !isDatedInFuture(liq.time_ms) &&
    typeof liq.coin === 'string' && liq.coin.length > 0 &&
    typeof liq.hash === 'string' && liq.hash.length > 0 &&
    typeof liq.liquidated_user === 'string' && liq.liquidated_user.length > 0 &&
    typeof liq.notional_total === 'number' && Number.isFinite(liq.notional_total) &&
    typeof liq.mark_px === 'number' && Number.isFinite(liq.mark_px) && liq.mark_px > 0
  );
}

/**
 * The REST list may send the direction in lowercase. Anything that is not long or short becomes
 * null instead of an invalid value: a bad `liq_dir` used to crash the whole batch and stall the
 * ingestion.
 */
export function normalizeLiquidationDirection(liq: Liquidation): Liquidation {
  const direction = String(liq.liq_dir).toLowerCase();
  return { ...liq, liq_dir: direction === 'long' ? 'Long' : direction === 'short' ? 'Short' : null };
}

/** Map a liquidation (REST or WebSocket format) to the repository's input. */
export function toRawLiquidationInput(liq: Liquidation): RawLiquidationCreateInput {
  return {
    tid: BigInt(liq.tid),
    time: new Date(liq.time_ms),
    timeMs: BigInt(liq.time_ms),
    coin: liq.coin,
    hash: liq.hash,
    liquidatedUser: liq.liquidated_user,
    sizeTotal: liq.size_total ?? 0,
    notionalTotal: liq.notional_total,
    fillPxVwap: liq.fill_px_vwap ?? liq.mark_px,
    markPx: liq.mark_px,
    method: liq.method,
    feeTotalLiquidated: liq.fee_total_liquidated,
    liquidators: liq.liquidators,
    liquidatorCount: liq.liquidator_count,
    liqDir: liq.liq_dir,
    rawData: liq as unknown as Prisma.InputJsonValue,
  };
}
