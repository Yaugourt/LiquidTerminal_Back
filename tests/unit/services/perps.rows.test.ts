/**
 * The Perpetuals rows and aggregates, on the mockup's real reading of
 * 2026-11-21 (354 tradable markets). The expected figures are the ones
 * recalculated from the raw reads in the redesign notes (20-OVERVIEW-V5-NOTES,
 * "Chiffres recalculés"); every weighted figure depends on all the markets.
 */
import fixture from '../../fixtures/perps/markets-2026-11-21.json';
import {
  buildMarketRows,
  buildPerpsRows,
  FUNDING_FLOOR_USD,
  PRICE_MOVE_FLOOR_USD,
} from '../../../src/services/perps/perps.rows';
import { perpsRowsSchema, type MarketRow } from '../../../src/contracts/perps/market-rows';
import type { Hip3UniverseMarket } from '../../../src/services/hip3/hip3-universe.core';
import type { Hip3UniverseInput, NativePerpContexts, PerpsRowsInput } from '../../../src/types/perps.types';

interface MockupMarket {
  c: string; d: string | null; v: number; oi: number; px: number; prev: number; f: number; pr: number | null;
  or: number; mid: number; ib: number | null; ia: number | null; bv: number; lev: number; iso: boolean;
}
const MARKETS = fixture.mk as MockupMarket[];

/** The mockup holds open interest in dollars; Hyperliquid sends it in base units. */
const baseUnits = (m: MockupMarket): number => m.oi / m.px;

function nativeInput(markets: MockupMarket[], extraDelisted: string[] = []): NativePerpContexts {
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

function hip3Market(m: MockupMarket): Hip3UniverseMarket {
  return {
    coin: m.c, dex: m.d as string, isHalted: false, maxLeverage: m.lev, reference: null,
    live: {
      markPx: m.px, oraclePx: m.or, midPx: m.mid, fundingRate: m.f, openInterest: baseUnits(m), volume24hUsd: m.v,
      prevDayPx: m.prev, premium: m.pr, impactPxs: m.ib === null || m.ia === null ? null : [m.ib, m.ia], dayBaseVlm: m.bv,
    },
  };
}

/** The 158 halted markets of the 6 halted DEX, and the DEX list as the universe snapshot gives it. */
function hip3Input(markets: MockupMarket[], withHalted = true): Hip3UniverseInput {
  const live = markets.map(hip3Market);
  const halted: Hip3UniverseMarket[] = [];
  if (withHalted) {
    for (let i = 0; i < fixture.halted.markets; i++) {
      const dex = fixture.halted.dexes[i % fixture.halted.dexes.length];
      halted.push({ coin: `${dex}:H${i}`, dex, isHalted: true, maxLeverage: 10, reference: null, live: null });
    }
  }
  const dexNames = [...new Set(live.map((m) => m.dex)), ...(withHalted ? fixture.halted.dexes : [])];
  return { markets: [...live, ...halted], dexes: dexNames.map((dex) => ({ dex })) };
}

const NATIVE = MARKETS.filter((m) => m.d === null);
const HIP3 = MARKETS.filter((m) => m.d !== null);
const FULL: PerpsRowsInput = { native: nativeInput(NATIVE, ['DELISTED1', 'DELISTED2']), hip3: hip3Input(HIP3) };

const pct = (x: number | null): number => (x as number) * 100;
const ids = (rows: Array<{ id: string }>): string[] => rows.map((r) => r.id);

describe('the full reading of 2026-11-21', () => {
  const result = buildPerpsRows(FULL);

  it('passes its own contract', () => {
    const parsed = perpsRowsSchema.safeParse(JSON.parse(JSON.stringify(result)));
    expect(parsed.success ? null : parsed.error.issues.slice(0, 3)).toBeNull();
  });

  it('counts the tradable markets: delisted natives and halted HIP-3 markets are out', () => {
    expect(result.totals.markets).toEqual({ total: 354, native: 179, hip3: 175 });
    expect(result.rows).toHaveLength(354);
    expect(result.complete).toBe(true);
  });

  it('shares volume, open interest and market counts between native and HIP-3', () => {
    expect(pct(result.shares.volume.native)).toBeCloseTo(66.49, 2);
    expect(pct(result.shares.volume.hip3)).toBeCloseTo(33.51, 2);
    expect(pct(result.shares.oi.native)).toBeCloseTo(57.13, 2);
    expect(pct(result.shares.oi.hip3)).toBeCloseTo(42.87, 2);
    expect(pct(result.shares.markets.native)).toBeCloseTo(50.6, 1);
    expect(pct(result.shares.markets.hip3)).toBeCloseTo(49.4, 1);
  });

  it('sums the markets own volume and open interest in dollars', () => {
    expect(result.totals.volumeUsd.native).toBeCloseTo(NATIVE.reduce((s, m) => s + m.v, 0), 0);
    expect(result.totals.oiUsd.total).toBeCloseTo(MARKETS.reduce((s, m) => s + m.oi, 0), -1);
    expect(result.totals.skipped).toEqual({ volume: 0, oi: 0 });
  });

  it('leads price moves with the average when no single market flips it', () => {
    const { moves } = result;
    expect(moves.floorUsd).toBe(PRICE_MOVE_FLOOR_USD);
    expect(moves.all.markets).toBe(162);
    expect([moves.up, moves.down, moves.flat]).toEqual([13, 149, 0]);
    expect(pct(moves.all.stats.avg)).toBeCloseTo(-6.466, 3);
    expect(moves.all.stats.flip).toBe(false);
    expect(moves.all.stats.headKind).toBe('avg');
    expect(moves.all.stats.head).toBe(moves.all.stats.avg);
    expect(moves.all.stats.influencer?.id).toBe('BTC');
    expect(pct(moves.all.stats.influencer?.without ?? null)).toBeCloseTo(-6.859, 3);
    expect(moves.native.markets).toBe(69);
    expect(pct(moves.native.stats.head)).toBeCloseTo(-6.498, 3);
    expect(moves.hip3.markets).toBe(93);
    expect(pct(moves.hip3.stats.head)).toBeCloseTo(-6.403, 3);
    expect(moves.skipped).toBe(0);
  });

  it('lists the five biggest gains and losses of the floored markets', () => {
    expect(ids(result.moves.gainers)).toEqual(['VVV', 'xyz:NATGAS', 'BLUR', 'xyz:CL', 'xyz:TTWO']);
    expect(ids(result.moves.losers)).toEqual(['xyz:SOXL', 'xyz:SNXX', 'xyz:MUU', 'USELESS', 'xyz:KORU']);
  });

  it('applies the 10 K dollar floor of the Markets tab when asked', () => {
    const { moves } = buildPerpsRows(FULL, { moveFloorUsd: 10_000 });
    expect(moves.floorUsd).toBe(10_000);
    expect(moves.all.markets).toBe(349);
    expect([moves.up, moves.down]).toEqual([29, 320]);
    expect(pct(moves.all.stats.head)).toBeCloseTo(-6.4631, 4);
    expect(pct(moves.native.stats.head)).toBeCloseTo(-6.4995, 4);
    expect(moves.native.markets).toBe(179);
    expect(pct(moves.hip3.stats.head)).toBeCloseTo(-6.391, 3);
    expect(moves.hip3.markets).toBe(170);
  });

  it('leads funding with the median when one market flips the average', () => {
    const { funding } = result;
    expect(funding.floorUsd).toBe(FUNDING_FLOOR_USD);
    expect(funding.all.stats.med).toBeCloseTo(1.445, 3);
    expect(funding.all.stats.avg).toBeCloseTo(-2.543, 3);
    expect(funding.all.stats.flip).toBe(true);
    expect(funding.all.stats.headKind).toBe('med');
    expect(funding.all.stats.head).toBe(funding.all.stats.med);
    expect(funding.all.stats.influencer?.id).toBe('xyz:SOXL');
    expect(funding.all.stats.influencer?.without).toBeCloseTo(0.419, 3);
    expect([funding.longsPay, funding.shortsPay, funding.atZero]).toEqual([237, 116, 1]);
    expect(funding.eligible).toBe(191);
  });

  it('gives native and HIP-3 funding their own flip test', () => {
    const { native, hip3 } = result.funding;
    expect(native.stats.avg).toBeCloseTo(0.795, 3);
    expect(native.stats.head).toBeCloseTo(1.445, 3);
    expect(native.stats.influencer?.id).toBe('HYPE');
    expect(hip3.stats.avg).toBeCloseTo(-6.992, 3);
    expect(hip3.stats.head).toBeCloseTo(5.475, 3);
  });

  it('lists the five highest and lowest funding among markets with 1 M dollars of open interest', () => {
    expect(ids(result.funding.highest)).toEqual(['xyz:PURRDAT', 'RESOLV', 'xyz:TLT', 'SAGA', 'xyz:KSTR']);
    expect(ids(result.funding.lowest)).toEqual(['xyz:SOXL', 'MET', 'xyz:JIO', 'xyz:SNXX', 'xyz:INTC']);
    expect(result.funding.highest[0].fundingYr).toBeCloseTo(206.3, 1);
    expect(result.funding.lowest[0].fundingYr).toBeCloseTo(-390.1, 1);
  });

  it('ranks the largest markets, and how much of the volume the top ten hold', () => {
    const { byVolume, byOi } = result.largest;
    expect(ids(byVolume.rows)).toEqual(['BTC', 'ETH', 'xyz:XYZ100', 'HYPE', 'xyz:ANT', 'xyz:NVDA', 'xyz:SP500', 'ZEC', 'xyz:SOXL', 'SOL']);
    expect(pct(byVolume.share)).toBeCloseTo(83.97, 2);
    expect(byVolume.hip3Count).toBe(5);
    expect(byOi.rows).toHaveLength(10);
    expect(byOi.rows[0].oiUsd as number).toBeGreaterThanOrEqual(byOi.rows[9].oiUsd as number);
  });

  it('sums by DEX: native first, then the active HIP-3 DEX by volume, with their share of the HIP-3 volume', () => {
    expect(result.byDex.map((d) => [d.dex, d.markets])).toEqual([['native', 179], ['xyz', 123], ['io', 18], ['para', 33], ['mkts', 1]]);
    const [native, xyz, io, para, mkts] = result.byDex;
    expect(native.volumeUsd).toBeCloseTo(12.53e9, -7);
    expect(native.oiUsd).toBeCloseTo(5.72e9, -7);
    expect(native.volumeShare).toBeNull();
    expect(pct(xyz.volumeShare)).toBeCloseTo(97.72, 2);
    expect(xyz.volumeUsd).toBeCloseTo(6.17e9, -7);
    expect(xyz.oiUsd).toBeCloseTo(4.17e9, -7);
    expect(io.volumeUsd).toBeCloseTo(133.2e6, -5);
    expect(para.oiUsd).toBeCloseTo(12.6e6, -5);
    expect(mkts.volumeUsd).toBeCloseTo(710e3, -3);
  });

  it('names the halted DEX and counts their halted markets', () => {
    expect(result.haltedDexes).toEqual(['abcd', 'cash', 'flx', 'hyna', 'km', 'vntl']);
    expect(result.haltedMarkets).toBe(158);
  });

  it('gives each row its figures: open interest in dollars, 24 h change, funding per year, premium', () => {
    const btc = result.rows.find((r) => r.id === 'BTC') as (typeof result.rows)[number];
    expect(btc).toMatchObject({ name: 'BTC', dex: null, category: 'crypto', markPx: 58004, prevDayPx: 61618, maxLeverage: 40, onlyIsolated: false, stale: false });
    expect(btc.oiUsd).toBeCloseTo(2_127_100_281, 0);
    expect(btc.chg24h).toBeCloseTo(58004 / 61618 - 1, 12);
    expect(btc.fundingYr).toBeCloseTo(-0.0000015576 * 8760 * 100, 9);
    expect(btc.premium).toBeCloseTo(-0.0011614402, 12);
    expect(btc.impactPxs).toEqual([57959.3, 57964]);
    expect(btc.dayBaseVlm).toBeCloseTo(126_488.89, 2);
    expect(btc).toMatchObject({ chg7d: null, capUsd: null, capUsedPct: null, atCap: null });
    const soxl = result.rows.find((r) => r.id === 'xyz:SOXL') as (typeof result.rows)[number];
    expect(soxl).toMatchObject({ name: 'SOXL', dex: 'xyz', category: null, onlyIsolated: null });
  });

  it('lists natives first, in universe order, then HIP-3', () => {
    expect(result.rows.slice(0, 3).map((r) => r.id)).toEqual(['BTC', 'ETH', 'ATOM']);
    expect(result.rows[179].dex).not.toBeNull();
    expect(result.rows.slice(0, 179).every((r) => r.dex === null)).toBe(true);
  });

  it('does not depend on the order of the input', () => {
    const [meta, contexts] = FULL.native as NativePerpContexts;
    const order = [...meta.universe.keys()].reverse();
    const reversed = buildPerpsRows({
      native: [{ universe: order.map((i) => meta.universe[i]) }, order.map((i) => contexts[i])],
      hip3: { ...(FULL.hip3 as Hip3UniverseInput), markets: [...(FULL.hip3 as Hip3UniverseInput).markets].reverse() },
    });
    expect(ids(reversed.moves.gainers)).toEqual(ids(result.moves.gainers));
    expect(ids(reversed.funding.lowest)).toEqual(ids(result.funding.lowest));
    expect(ids(reversed.largest.byVolume.rows)).toEqual(ids(result.largest.byVolume.rows));
    expect(reversed.moves.all.stats.avg).toBeCloseTo(result.moves.all.stats.avg as number, 12);
  });
});

describe('partial and degenerate input', () => {
  it('builds native rows only when there is no HIP-3 copy, and makes every share and split null', () => {
    const result = buildPerpsRows({ native: FULL.native, hip3: null });
    expect(result.sources).toEqual({ native: true, hip3: false });
    expect(result.complete).toBe(false);
    expect(result.rows).toHaveLength(179);
    expect(result.rows.every((r) => r.dex === null)).toBe(true);
    expect(result.totals.markets).toEqual({ total: null, native: 179, hip3: null });
    expect(result.totals.volumeUsd.total).toBeNull();
    expect(result.totals.volumeUsd.hip3).toBeNull();
    expect(result.totals.volumeUsd.native).toBeGreaterThan(0);
    expect(result.shares).toEqual({
      volume: { native: null, hip3: null },
      oi: { native: null, hip3: null },
      markets: { native: null, hip3: null },
    });
    expect(result.haltedDexes).toBeNull();
    expect(result.haltedMarkets).toBeNull();
    expect(result.byDex.map((d) => d.dex)).toEqual(['native']);
    expect(result.moves.native.markets).toBe(69);
    expect(result.moves.hip3.markets).toBe(0);
    expect(result.moves.hip3.stats.head).toBeNull();
    expect(perpsRowsSchema.safeParse(JSON.parse(JSON.stringify(result))).success).toBe(true);
  });

  it('builds HIP-3 rows only when there is no native copy', () => {
    const result = buildPerpsRows({ native: null, hip3: FULL.hip3 });
    expect(result.sources).toEqual({ native: false, hip3: true });
    expect(result.rows).toHaveLength(175);
    expect(result.totals.markets).toEqual({ total: null, native: null, hip3: 175 });
    expect(result.shares.volume.hip3).toBeNull();
    expect(result.haltedMarkets).toBe(158);
  });

  it('answers with nothing at all when there is no copy of either', () => {
    const result = buildPerpsRows({ native: null, hip3: null });
    expect(result.rows).toEqual([]);
    expect(result.totals.volumeUsd).toEqual({ total: null, native: null, hip3: null });
    expect(result.totals.markets).toEqual({ total: null, native: null, hip3: null });
    expect(result.moves.all.stats.head).toBeNull();
    expect(result.funding.all.stats.head).toBeNull();
    expect(result.largest.byVolume).toEqual({ rows: [], share: null, hip3Count: 0 });
    expect(result.byDex).toEqual([]);
  });

  it('counts an empty universe as zero markets, with no share (nothing to share)', () => {
    const result = buildPerpsRows({ native: [{ universe: [] }, []], hip3: { markets: [], dexes: [] } });
    expect(result.complete).toBe(true);
    expect(result.totals.markets).toEqual({ total: 0, native: 0, hip3: 0 });
    expect(result.totals.volumeUsd).toEqual({ total: null, native: null, hip3: null });
    expect(result.shares.markets).toEqual({ native: null, hip3: null });
    expect(result.shares.volume).toEqual({ native: null, hip3: null });
    expect(result.haltedDexes).toEqual([]);
    expect(result.haltedMarkets).toBe(0);
  });

  it('uses no native context whose list is not as long as the universe', () => {
    const [meta, contexts] = FULL.native as NativePerpContexts;
    const built = buildMarketRows({ native: [meta, contexts.slice(1)], hip3: null });
    expect(built.native).toBeNull();
    expect(buildPerpsRows({ native: [meta, contexts.slice(1)], hip3: FULL.hip3 }).sources.native).toBe(false);
  });

  it('leaves a market with a missing mark or previous price in the list with null figures, out of the weighted figures, and counts it', () => {
    const one = (name: string, over: Record<string, string | null>) => ({
      name, szDecimals: 3, maxLeverage: 10, ctx: { dayNtlVlm: '5000000', funding: '0.00001', impactPxs: ['9', '11'], markPx: '10', midPx: '10', openInterest: '1000000', oraclePx: '10', premium: '0', prevDayPx: '8', ...over },
    });
    const markets = [one('OK', {}), one('NOMARK', { markPx: null }), one('NOPREV', { prevDayPx: null }), one('ZEROPREV', { prevDayPx: '0' }), one('NOOI', { openInterest: null })];
    const input: PerpsRowsInput = {
      native: [{ universe: markets.map(({ name, szDecimals, maxLeverage }) => ({ name, szDecimals, maxLeverage })) }, markets.map((m) => m.ctx as never)],
      hip3: { markets: [], dexes: [] },
    };
    const result = buildPerpsRows(input);
    const byId = Object.fromEntries(result.rows.map((r) => [r.id, r]));
    expect(byId.NOMARK).toMatchObject({ markPx: null, chg24h: null, oiUsd: null });
    expect(byId.NOPREV).toMatchObject({ prevDayPx: null, chg24h: null });
    expect(byId.ZEROPREV.chg24h).toBeNull();
    expect(byId.NOOI).toMatchObject({ oiUsd: null, chg24h: 0.25 });
    expect(result.rows).toHaveLength(5);
    // OK and NOOI have a change; the other three do not.
    expect(result.moves.skipped).toBe(3);
    expect(result.moves.all.markets).toBe(2);
    expect(result.moves.all.stats.head).toBeCloseTo(0.25, 12);
    // Funding needs an open interest: NOMARK and NOOI have none.
    expect(result.funding.skipped).toBe(2);
    expect(result.funding.all.markets).toBe(3);
    // Their volume still counts; their open interest does not.
    expect(result.totals.volumeUsd.total).toBe(25_000_000);
    expect(result.totals.skipped).toEqual({ volume: 0, oi: 2 });
    expect(result.totals.oiUsd.total).toBe(3 * 10_000_000);
  });

  it('keeps a premium of zero as 0 and an absent premium as null', () => {
    const rows = buildPerpsRows(FULL).rows;
    expect(rows.filter((r) => r.premium === 0).length).toBe(MARKETS.filter((m) => m.pr === 0).length);
    expect(rows.filter((r) => r.premium === null).length).toBe(MARKETS.filter((m) => m.pr === null).length);
    expect(MARKETS.filter((m) => m.pr === 0).length).toBeGreaterThan(0);
    expect(MARKETS.filter((m) => m.pr === null).length).toBeGreaterThan(0);
  });

  it('builds a HIP-3 row from the data API alone, marked stale, when Hyperliquid has sent nothing', () => {
    const market: Hip3UniverseMarket = {
      coin: 'io:A', dex: 'io', isHalted: false, maxLeverage: 5, live: null,
      reference: {
        markPx: 100, oraclePx: 99, fundingRate: 0.00001, openInterest: 10, volume24hUsd: 3_000, fees24hUsd: 1, trades24h: 2,
        totalVolumeUsd: 1, totalFeesUsd: 1, updatedAt: 1, readAt: 2,
      },
    };
    const [row] = buildMarketRows({ native: null, hip3: { markets: [market], dexes: [{ dex: 'io' }] } }).hip3 as MarketRow[];
    expect(row).toMatchObject({ stale: true, markPx: 100, oiUsd: 1_000, volume24hUsd: 3_000, fundingYr: 0.00001 * 8760 * 100, chg24h: null, premium: null, impactPxs: null, dayBaseVlm: null });
  });

  it('reads a live part saved before premium, impact prices and base volume existed as having none', () => {
    const live = hip3Market(HIP3[0]);
    const old = { ...live, live: { ...live.live, premium: undefined, impactPxs: undefined, dayBaseVlm: undefined } } as unknown as Hip3UniverseMarket;
    const [row] = buildMarketRows({ native: null, hip3: { markets: [old], dexes: [] } }).hip3 as MarketRow[];
    expect(row).toMatchObject({ premium: null, impactPxs: null, dayBaseVlm: null, stale: false });
    expect(row.markPx).toBe(HIP3[0].px);
  });

  it('counts a DEX whose markets are all halted as halted, and one with a single tradable market as active', () => {
    const halted = (coin: string, dex: string): Hip3UniverseMarket => ({ coin, dex, isHalted: true, maxLeverage: 10, reference: null, live: null });
    const result = buildPerpsRows({
      native: null,
      hip3: { markets: [hip3Market(HIP3[0]), halted('xyz:OLD', 'xyz'), halted('gone:A', 'gone'), halted('gone:B', 'gone')], dexes: [{ dex: 'xyz' }, { dex: 'gone' }, { dex: 'empty' }] },
    });
    expect(result.haltedDexes).toEqual(['empty', 'gone']);
    // The halted market of the active DEX is not counted: only those of halted DEX are.
    expect(result.haltedMarkets).toBe(2);
    expect(result.rows).toHaveLength(1);
  });
});
