import fixture from './markets-2026-11-21.json';
import type { Hip3UniverseMarket } from '../../../src/services/hip3/hip3-universe.core';
import type { Hip3UniverseInput, NativePerpContexts } from '../../../src/types/perps.types';

/**
 * The mockup's reading of 2026-11-21 (`markets-2026-11-21.json`) turned back
 * into what the rows module takes in: Hyperliquid's native contexts and the
 * HIP-3 universe snapshot's markets. Shared by the tests of the rows, the
 * snapshot and the routes, so they all start from the same 354 markets.
 */

export interface MockupMarket {
  c: string; d: string | null; v: number; oi: number; px: number; prev: number; f: number; pr: number | null;
  or: number; mid: number; ib: number | null; ia: number | null; bv: number; lev: number; iso: boolean;
}
export const MARKETS = fixture.mk as MockupMarket[];
export const HALTED = fixture.halted;

/** The mockup holds open interest in dollars; Hyperliquid sends it in base units. */
const baseUnits = (m: MockupMarket): number => m.oi / m.px;

export function nativeInput(markets: MockupMarket[], extraDelisted: string[] = []): NativePerpContexts {
  const universe = [
    ...markets.map((m) => ({ name: m.c, szDecimals: 3, maxLeverage: m.lev, onlyIsolated: m.iso })),
    ...extraDelisted.map((name) => ({ name, szDecimals: 3, maxLeverage: 3, isDelisted: true })),
  ];
  const ctx = (m?: MockupMarket) => ({
    dayNtlVlm: String(m?.v ?? 0), dayBaseVlm: String(m?.bv ?? 0), funding: String(m?.f ?? 0), impactPxs: [String(m?.ib ?? 0), String(m?.ia ?? 0)],
    markPx: String(m?.px ?? 0), midPx: String(m?.mid ?? 0), openInterest: String(m ? baseUnits(m) : 0), oraclePx: String(m?.or ?? 0),
    premium: String(m?.pr ?? 0), prevDayPx: String(m?.prev ?? 0),
  });
  return [{ universe }, [...markets.map(ctx), ...extraDelisted.map(() => ctx())]];
}

export function hip3Market(m: MockupMarket): Hip3UniverseMarket {
  return {
    coin: m.c, dex: m.d as string, isHalted: false, maxLeverage: m.lev, reference: null,
    live: {
      markPx: m.px, oraclePx: m.or, midPx: m.mid, fundingRate: m.f, openInterest: baseUnits(m), volume24hUsd: m.v,
      prevDayPx: m.prev, premium: m.pr, impactPxs: m.ib === null || m.ia === null ? null : [m.ib, m.ia], dayBaseVlm: m.bv,
    },
  };
}

/** The 158 halted markets of the 6 halted DEX, and the DEX list as the universe snapshot gives it. */
export function hip3Input(markets: MockupMarket[], withHalted = true): Hip3UniverseInput {
  const live = markets.map(hip3Market);
  const halted: Hip3UniverseMarket[] = [];
  if (withHalted) {
    for (let i = 0; i < HALTED.markets; i++) {
      const dex = HALTED.dexes[i % HALTED.dexes.length];
      halted.push({ coin: `${dex}:H${i}`, dex, isHalted: true, maxLeverage: 10, reference: null, live: null });
    }
  }
  const dexNames = [...new Set(live.map((m) => m.dex)), ...(withHalted ? HALTED.dexes : [])];
  return { markets: [...live, ...halted], dexes: dexNames.map((dex) => ({ dex })) };
}

export const NATIVE = MARKETS.filter((m) => m.d === null);
export const HIP3 = MARKETS.filter((m) => m.d !== null);

/** The two inputs of the full reading: 179 native markets (2 delisted ones besides) and 175 live HIP-3 markets (158 halted ones besides). */
export const FULL_NATIVE = nativeInput(NATIVE, ['DELISTED1', 'DELISTED2']);
export const FULL_HIP3 = hip3Input(HIP3);
