import { SpotContext, AssetContext } from '../../types/market.types';
import { SPOT_REMOVED_TOKEN_INDEX, SPOT_USDC_TOKEN_INDEX } from '../../constants/spot';
import * as unitTokens from '../../clients/hyperliquid/spot/unit.json';
import type { Hip3UniverseMarket } from '../hip3/hip3-universe.core';

/**
 * What the market alerts read in the copies of the spot and HIP-3 pollers, and the funding sign tracker. No I/O.
 */

/** A spot token's figures, from its pair quoted in USDC. */
export interface SpotRow {
  /** The token's name, as Hyperliquid spells it. */
  name: string;
  /** The name the site shows and addresses the token by (UBTC is "BTC"). */
  shown: string;
  /** Mark price: the price the site shows. */
  markPx: number;
  prevDayPx: number;
}

/**
 * One row per token with a USDC pair that traded in the last 24 h and has a mid. Without either, the mark price says
 * nothing about a market. Two pairs for a token: the most traded one.
 */
export function spotRows(meta: SpotContext, ctxs: AssetContext[]): SpotRow[] {
  const tokens = new Map(meta.tokens.map((t) => [t.index, t.name]));
  const byPair = new Map(ctxs.map((c) => [c.coin, c]));
  const best = new Map<number, { row: SpotRow; volume: number }>();
  for (const pair of meta.universe) {
    const [base, quote] = pair.tokens;
    if (quote !== SPOT_USDC_TOKEN_INDEX || base === SPOT_REMOVED_TOKEN_INDEX) continue;
    const ctx = byPair.get(pair.name);
    const name = tokens.get(base);
    if (!ctx || !name) continue;
    const volume = Number(ctx.dayNtlVlm);
    const markPx = Number(ctx.markPx);
    if (!(volume > 0) || !(Number(ctx.midPx) > 0) || !(markPx > 0)) continue;
    if (volume <= (best.get(base)?.volume ?? 0)) continue;
    const shown = unitTokens[name as keyof typeof unitTokens] || name;
    best.set(base, { volume, row: { name, shown, markPx, prevDayPx: Number(ctx.prevDayPx) } });
  }
  return [...best.values()].map((b) => b.row);
}

export interface Hip3Row {
  name: string;
  maxLeverage: number;
  markPx: number;
  /** 0 when the copy has no price of yesterday: no 24 h move then. */
  prevDayPx: number;
  /** NaN when the copy has none. */
  funding: number;
  openInterest: number;
}

/** The HIP-3 markets that trade: not halted (a delisted one is), with a live price. */
export function hip3Rows(markets: readonly Hip3UniverseMarket[]): Hip3Row[] {
  const rows: Hip3Row[] = [];
  for (const m of markets) {
    const live = m.live;
    if (m.isHalted || !live || !(live.markPx !== null && live.markPx > 0)) continue;
    rows.push({
      name: m.coin,
      maxLeverage: m.maxLeverage ?? 0,
      markPx: live.markPx,
      prevDayPx: live.prevDayPx ?? 0,
      funding: live.fundingRate ?? NaN,
      openInterest: live.openInterest ?? NaN,
    });
  }
  return rows;
}

// ============================================================================
// FUNDING SIGN
// ============================================================================

export type FundingSign = 1 | -1;

/** Hourly rate under which the funding has no sign: 0.0002 % an hour, 1.75 % a year. */
export const FLIP_DEAD_BAND = 0.000002;
/** A new sign counts once it has stayed, beyond the band, this long. */
export const FLIP_HOLD_MS = 30 * 60_000;
/** Two readings further apart than this say nothing of the time between them: the hold starts again. */
const FLIP_MAX_GAP_MS = 3 * 60_000;

export interface FundingFlip {
  coin: string;
  sign: FundingSign;
  /** Hourly rate, as a fraction. */
  rate: number;
}

/**
 * The confirmed funding sign of each market. The first confirmed sign of a market is only recorded; a later opposite one
 * that holds is a flip. Zero, a missing rate and anything inside the dead band are no sign.
 */
export class FundingSignTracker {
  private readonly pending = new Map<string, { sign: FundingSign; since: number; last: number }>();

  constructor(private readonly confirmed: Map<string, FundingSign> = new Map()) {}

  get signs(): Record<string, FundingSign> {
    return Object.fromEntries(this.confirmed);
  }

  update(rows: readonly { name: string; funding: number }[], ts: number): FundingFlip[] {
    const flips: FundingFlip[] = [];
    for (const { name: coin, funding: rate } of rows) {
      // NaN fails the comparison too.
      const sign: FundingSign | null = Math.abs(rate) >= FLIP_DEAD_BAND ? (rate > 0 ? 1 : -1) : null;
      const known = this.confirmed.get(coin);
      if (sign === null || sign === known) {
        this.pending.delete(coin);
        continue;
      }
      let p = this.pending.get(coin);
      if (!p || p.sign !== sign || ts - p.last > FLIP_MAX_GAP_MS) p = { sign, since: ts, last: ts };
      p.last = ts;
      this.pending.set(coin, p);
      if (ts - p.since < FLIP_HOLD_MS) continue;
      this.pending.delete(coin);
      this.confirmed.set(coin, sign);
      if (known !== undefined) flips.push({ coin, sign, rate });
    }
    return flips;
  }
}
