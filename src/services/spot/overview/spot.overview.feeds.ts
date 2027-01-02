import { SPOT_AUCTION_FLOOR_HYPE, SPOT_AUCTION_SALES_WINDOW_MS, SPOT_FEES_WINDOW_S, SPOT_FEES_WINDOW_SLACK_S } from '../../../constants/spot';
import type { SpotDailyCopy } from '../../../contracts/spot/copies';
import type { SpotAuction, SpotDays, SpotFees } from '../../../contracts/spot/overview';
import type { AuctionInfo, GasAuctionResponse } from '../../../types/auction.types';
import type { FeeData } from '../../../types/fees.types';
import { closestFeeEntry } from '../../fees/fees.window';
import { isHypeUsdc, spotDayMarket, sumDay, type SpotDayMarket } from '../section/spot.days';
import type { SpotModel } from '../section/spot.model';

/*
 * The figures of the Spot Overview made from the other copies: the daily candles, the fee series, the deploy auction
 * and its past sales. Pure.
 */

const MICRO_USD = 1_000_000;

/** Spot fees of the 24 hours before the last reading of the cumulative series; null when the series has no such window. */
export function spotFees(series: FeeData[]): SpotFees | null {
  const last = series.reduce<FeeData | null>((latest, entry) => (!latest || entry.time > latest.time ? entry : latest), null);
  if (!last) return null;
  const target = last.time - SPOT_FEES_WINDOW_S;
  const first = closestFeeEntry(series, target, last.time);
  if (!first || Math.abs(first.time - target) > SPOT_FEES_WINDOW_SLACK_S) return null;
  const spot = last.total_spot_fees - first.total_spot_fees;
  const total = last.total_fees - first.total_fees;
  // A counter that went back is not a fee: no window.
  if (!(spot >= 0) || !(total >= 0)) return null;
  return { from: first.time * 1000, to: last.time * 1000, spotUsd: spot / MICRO_USD, shareOfAllFees: total > 0 ? Math.min(1, spot / total) : null };
}

/** The volume of the whole market by complete UTC day, and what was read of it: HYPE/USDC apart, the other pairs summed. */
export interface SpotDaysRead {
  data: SpotDays;
  market: SpotDayMarket;
}

/** Null when no pair has its candles, or HYPE/USDC has none (see `spotDayMarket`). */
export function spotDays(model: SpotModel, copy: SpotDailyCopy, now: number): SpotDaysRead | null {
  const market = spotDayMarket(model, copy, now);
  if (!market) return null;
  const hype = market.read.filter(({ pair }) => isHypeUsdc(pair));
  const others = market.read.filter((entry) => !hype.includes(entry));
  return {
    data: { points: market.days.map((at) => ({ at, hypeUsdc: sumDay(hype, at), others: sumDay(others, at) })), pairsRead: market.read.length, pairsTotal: model.pairs.length },
    market,
  };
}

const numberOrNull = (raw: string | null | undefined): number | null => {
  const value = raw === null || raw === undefined || raw === '' ? Number.NaN : Number(raw);
  return Number.isFinite(value) ? value : null;
};

/** The sales of the last 30 days and those paid at the floor. The list writes HYPE amounts with a minus sign. */
function salesCount(sales: AuctionInfo[], now: number): { sales30d: number; atFloor30d: number } {
  const recent = sales.filter((sale) => sale.time > now - SPOT_AUCTION_SALES_WINDOW_MS && sale.time <= now);
  return { sales30d: recent.length, atFloor30d: recent.filter((sale) => Math.abs(Number(sale.deployGas)) === SPOT_AUCTION_FLOOR_HYPE).length };
}

/** The slot of the spot deploy auction; null when the state holds no slot this version can read. */
export function spotAuction(state: GasAuctionResponse, sales: AuctionInfo[] | null, now: number): SpotAuction | null {
  const slot = state.gasAuction;
  const startHype = numberOrNull(slot?.startGas);
  if (!slot || startHype === null || !Number.isFinite(slot.startTimeSeconds) || !Number.isFinite(slot.durationSeconds)) return null;
  // `endGas` is written once the slot is taken: there is no price left to pay.
  const soldHype = numberOrNull(slot.endGas);
  const counted = sales ? salesCount(sales, now) : { sales30d: null, atFloor30d: null };
  return {
    startAt: slot.startTimeSeconds * 1000,
    endAt: (slot.startTimeSeconds + slot.durationSeconds) * 1000,
    startHype,
    priceHype: soldHype === null ? numberOrNull(slot.currentGas) : null,
    soldHype,
    floorHype: SPOT_AUCTION_FLOOR_HYPE,
    ...counted,
  };
}
