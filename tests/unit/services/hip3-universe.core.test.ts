/**
 * The HIP-3 universe, the part without I/O:
 * - the DEX come from `allPerpMetas` (every slot but the native one), named by their markets' prefix;
 * - a tour reads a DEX whole, or its live markets one by one when that costs less, and never a DEX
 *   with nothing live;
 * - a row carries the data API's values (the reference) and Hyperliquid's (live), each or neither;
 * - a reference read too long ago is dropped; contexts that do not line up with the universe are not used;
 * - the two sources are compared on sums, and only a gap over 1 % on a sum of $100k or more is reported.
 */
import {
  assembleUniverse,
  compareSources,
  hip3Dexes,
  Hip3UniverseMarket,
  KeptReference,
  planCredits,
  planReads,
  providerTimeMs,
  readCredits,
  snapshotRows,
  toReference,
} from '../../../src/services/hip3/hip3-universe.core';

const market = (name: string, isDelisted = false): { name: string; isDelisted?: boolean; maxLeverage: number } => ({
  name,
  maxLeverage: 10,
  ...(isDelisted ? { isDelisted: true } : {}),
});
const many = (dex: string, live: number, halted: number): ReturnType<typeof market>[] => [
  ...Array.from({ length: live }, (_, i) => market(`${dex}:L${i}`)),
  ...Array.from({ length: halted }, (_, i) => market(`${dex}:H${i}`, true)),
];

/** The shape measured on 2026-11-26: xyz 125 live of 150, mkts 1 of 24, flx 0 of 16, io 19 of 27. */
const METAS = [
  { universe: [market('BTC'), market('ETH')] },
  { universe: many('xyz', 125, 25) },
  { universe: many('mkts', 1, 23) },
  { universe: many('flx', 0, 16) },
  null,
  { universe: many('io', 19, 8) },
  { universe: [] },
];

describe('hip3Dexes', () => {
  it('lists every HIP-3 DEX with its markets, and leaves the native perps and empty slots out', () => {
    const dexes = hip3Dexes(METAS);
    expect(dexes.map((d) => [d.dex, d.markets.length, d.live])).toEqual([
      ['xyz', 150, 125],
      ['mkts', 24, 1],
      ['flx', 16, 0],
      ['io', 27, 19],
    ]);
    expect(dexes[1].markets[0]).toEqual({ coin: 'mkts:L0', isDelisted: false, maxLeverage: 10 });
    expect(dexes[1].markets[1].isDelisted).toBe(true);
  });
});

describe('planReads', () => {
  it('bills 2 credits a call plus 1 per 10 rows', () => {
    expect(readCredits(1)).toBe(3);
    expect(readCredits(27)).toBe(5);
    expect(readCredits(150)).toBe(17);
  });

  it('reads a DEX whole, one live market among many by itself, and never a DEX with nothing live', () => {
    const dexes = hip3Dexes(METAS);
    expect(planReads(dexes)).toEqual([
      { dex: 'xyz', by: 'dex' },
      { dex: 'mkts', by: 'coin', coin: 'mkts:L0' },
      { dex: 'io', by: 'dex' },
    ]);
    // 17 (xyz) + 3 (one mkts market) + 5 (io); the whole list would be 2 + ceil(217 / 10) = 24.
    expect(planCredits(dexes)).toBe(25);
  });

  it('reads the DEX whole when one by one costs the same', () => {
    // 2 live of 31: 6 credits one by one, 6 whole.
    expect(planReads(hip3Dexes([null, { universe: many('eq', 2, 29) }]))).toEqual([{ dex: 'eq', by: 'dex' }]);
  });
});

describe('provider rows', () => {
  it('reads the provider time as UTC', () => {
    expect(providerTimeMs('2026-11-30T14:43:54.779000')).toBe(Date.UTC(2026, 10, 30, 14, 43, 54, 779));
    expect(providerTimeMs('2026-11-30T14:43:54Z')).toBe(Date.UTC(2026, 10, 30, 14, 43, 54));
    expect(providerTimeMs('')).toBeNull();
    expect(providerTimeMs(undefined)).toBeNull();
  });

  it('takes a bare array or one wrapped in data', () => {
    expect(snapshotRows([{ coin: 'io:A' }])).toHaveLength(1);
    expect(snapshotRows({ data: [{ coin: 'io:A' }, { coin: 'io:B' }] })).toHaveLength(2);
    expect(snapshotRows({ error: 'x' })).toEqual([]);
    expect(snapshotRows(null)).toEqual([]);
  });

  it('keeps a missing or unreadable figure as null, not as zero', () => {
    const reference = toReference(
      { coin: 'io:A', current_mark_price: 147.82, open_interest: '56370.91', volume_24h: null, trades_24h: 'n/a', last_update: '2026-11-30T14:43:54.779000' },
      1_000
    );
    expect(reference).toMatchObject({ markPx: 147.82, openInterest: 56370.91, volume24hUsd: null, trades24h: null, fees24hUsd: null, readAt: 1_000 });
    expect(reference.updatedAt).toBe(Date.UTC(2026, 10, 30, 14, 43, 54, 779));
  });
});

const NOW = 10_000_000;
const MAX_AGE = 600_000;
const kept = (coin: string, over: Partial<KeptReference['reference']> = {}, isHalted = false): [string, KeptReference] => [
  coin,
  {
    isHalted,
    reference: {
      markPx: 100, oraclePx: 100, fundingRate: 0.00001, openInterest: 1_000, volume24hUsd: 5_000_000,
      fees24hUsd: 10, trades24h: 5, totalVolumeUsd: 1, totalFeesUsd: 1, updatedAt: NOW - 5_000, readAt: NOW - 1_000, ...over,
    },
  },
];
const ctx = (over: Record<string, string | readonly string[] | null> = {}): Record<string, string | readonly string[] | null> => ({
  markPx: '100', oraclePx: '100.5', midPx: null, funding: '0.00001', openInterest: '1000', dayNtlVlm: '5000000', prevDayPx: '98',
  premium: '0.0004', impactPxs: ['99.9', '100.1'], dayBaseVlm: '50000', ...over,
});

describe('assembleUniverse', () => {
  const dexes = hip3Dexes([null, { universe: [market('io:A'), market('io:B', true), market('io:C')] }]);

  it('gives each market its reference and its live values, by position in the universe', () => {
    const markets = assembleUniverse(
      dexes,
      new Map([kept('io:A'), kept('io:B', {}, true)]),
      new Map([['io', [ctx({ markPx: '101' }), ctx({ markPx: '0' }), ctx({ markPx: '7' })]]]),
      NOW,
      MAX_AGE
    );
    expect(markets.map((m) => m.coin)).toEqual(['io:A', 'io:B', 'io:C']);
    expect(markets[0]).toMatchObject({ dex: 'io', isHalted: false, maxLeverage: 10 });
    expect(markets[0].reference?.markPx).toBe(100);
    expect(markets[0].live).toEqual({
      markPx: 101, oraclePx: 100.5, midPx: null, fundingRate: 0.00001, openInterest: 1000, volume24hUsd: 5_000_000, prevDayPx: 98,
      premium: 0.0004, impactPxs: [99.9, 100.1], dayBaseVlm: 50_000,
    });
    expect(markets[1].isHalted).toBe(true);
    // Never read by a tour: no reference, the halt flag is Hyperliquid's.
    expect(markets[2]).toMatchObject({ reference: null, isHalted: false });
    expect(markets[2].live?.markPx).toBe(7);
  });

  it('keeps a premium of zero as zero, and an absent premium, impact price or base volume as null', () => {
    const zero = assembleUniverse(dexes, new Map(), new Map([['io', [ctx({ premium: '0.0' }), ctx(), ctx()]]]), NOW, MAX_AGE);
    expect(zero[0].live?.premium).toBe(0);
    const absent = assembleUniverse(
      dexes,
      new Map(),
      new Map([['io', [ctx({ premium: null, impactPxs: ['99.9'], dayBaseVlm: undefined as unknown as null }), ctx({ impactPxs: null }), ctx({ impactPxs: ['x', '1'] })]]]),
      NOW,
      MAX_AGE
    );
    expect(absent.map((m) => [m.live?.premium, m.live?.impactPxs, m.live?.dayBaseVlm])).toEqual([
      [null, null, null],
      [0.0004, null, 50_000],
      [0.0004, null, 50_000],
    ]);
  });

  it('takes the halt flag from the data API when it was read, from Hyperliquid otherwise', () => {
    const markets = assembleUniverse(dexes, new Map([kept('io:A', {}, true)]), null, NOW, MAX_AGE);
    expect(markets[0].isHalted).toBe(true); // the data API says halted, Hyperliquid not delisted
    expect(markets[1].isHalted).toBe(true); // not read: delisted on Hyperliquid
    expect(markets.every((m) => m.live === null)).toBe(true);
  });

  it('drops a reference read too long ago', () => {
    const markets = assembleUniverse(dexes, new Map([kept('io:A', { readAt: NOW - MAX_AGE - 1 }, true)]), null, NOW, MAX_AGE);
    expect(markets[0].reference).toBeNull();
    expect(markets[0].isHalted).toBe(false);
  });

  it('uses no live value of a DEX whose contexts do not line up with its universe', () => {
    const markets = assembleUniverse(dexes, new Map(), new Map([['io', [ctx(), ctx()]]]), NOW, MAX_AGE);
    expect(markets.every((m) => m.live === null)).toBe(true);
  });
});

describe('compareSources', () => {
  const row = (coin: string, dex: string, refOi: number, liveOi: number, refVol: number, liveVol: number, isHalted = false): Hip3UniverseMarket => ({
    coin, dex, isHalted, maxLeverage: 10,
    reference: { ...kept(coin)[1].reference, openInterest: refOi, markPx: 100, volume24hUsd: refVol },
    live: { markPx: 100, oraclePx: 100, midPx: 100, fundingRate: 0, openInterest: liveOi, volume24hUsd: liveVol, prevDayPx: 99, premium: 0, impactPxs: [99, 101], dayBaseVlm: 1 },
  });

  it('reports nothing while the sums are within 1 %', () => {
    const result = compareSources([row('xyz:A', 'xyz', 10_000, 10_050, 2_000_000, 2_010_000), row('io:B', 'io', 5_000, 5_000, 1_000_000, 1_000_000)], NOW);
    expect(result.markets).toBe(2);
    expect(result.openInterestUsd).toEqual({ reference: 1_500_000, live: 1_505_000, gapPct: expect.closeTo(0.332, 2) });
    expect(result.over).toEqual([]);
  });

  it('reports the sums (all, then the DEX) further apart than 1 %', () => {
    const result = compareSources([row('xyz:A', 'xyz', 10_000, 10_000, 2_000_000, 2_000_000), row('io:B', 'io', 5_000, 6_000, 1_000_000, 1_000_000)], NOW);
    expect(result.over).toEqual([
      { scope: 'all', field: 'openInterestUsd', reference: 1_500_000, live: 1_600_000, gapPct: 6.25 },
      { scope: 'io', field: 'openInterestUsd', reference: 500_000, live: 600_000, gapPct: 16.67 },
    ]);
  });

  it('leaves out halted markets, markets with one source only, and sums under $100k', () => {
    const oneSource: Hip3UniverseMarket = { ...row('xyz:C', 'xyz', 1, 9, 1, 9), live: null };
    const result = compareSources(
      [
        row('xyz:A', 'xyz', 10_000, 10_000, 2_000_000, 2_000_000),
        row('xyz:H', 'xyz', 10_000, 90_000, 1, 9_000_000, true),
        oneSource,
        row('tiny:D', 'tiny', 100, 500, 20_000, 60_000), // $10k against $50k of OI, $20k against $60k of volume
      ],
      NOW
    );
    expect(result.markets).toBe(2);
    expect(result.over.filter((gap) => gap.scope === 'tiny')).toEqual([]);
    // The thin DEX still weighs in the total, which stays within the limit here? No: 1,010,000 vs 1,050,000 = 3.8 %.
    expect(result.over.map((gap) => [gap.scope, gap.field])).toEqual([
      ['all', 'openInterestUsd'],
      ['all', 'volume24hUsd'],
    ]);
  });

  it('counts nothing and reports nothing when no market has both sources', () => {
    const result = compareSources([], NOW);
    expect(result).toMatchObject({ markets: 0, over: [] });
    expect(result.openInterestUsd.gapPct).toBeNull();
  });
});
