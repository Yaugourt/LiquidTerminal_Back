/**
 * The hourly lines of the Overview, without any I/O: what is followed, what is
 * due, how a read becomes a line, and the 7 d change measured from it.
 */
import {
  CHG7D_MIN_HOURS,
  SERIES_HOURS,
  change7d,
  dueBoundary,
  fundingSeriesFromRows,
  planPass,
  pointsOf,
  priceSeriesFromCandles,
  priceSpanHours,
  wantedMarkets,
} from '../../../src/services/perps/perps.series';
import { buildPerpsRows } from '../../../src/services/perps/perps.rows';
import { PERPS_SERIES_KEEP_MS } from '../../../src/constants/perps.cache';
import type { StoredGroup, PriceSeries } from '../../../src/contracts/perps/series';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 6, 9, 41, 0);
const HOUR = Date.UTC(2026, 11, 6, 9);

const candle = (hour: number, o: number, c: number) => ({ t: hour, o: String(o), c: String(c) });
/** Closed candles for the 168 hours that ended at the latest closed hour, one per hour, closing at 100 + index. */
const fullCandles = () => Array.from({ length: SERIES_HOURS }, (_, i) => candle(HOUR - (SERIES_HOURS - i) * H, 99 + i, 100 + i));

describe('dueBoundary', () => {
  it('is hh:01 of this hour once it has passed, hh:01 of the last hour before it', () => {
    expect(dueBoundary(HOUR + 2 * 60_000)).toBe(HOUR + 60_000);
    expect(dueBoundary(HOUR + 30_000)).toBe(HOUR - H + 60_000);
    expect(dueBoundary(HOUR + 60_000)).toBe(HOUR + 60_000);
  });
});

describe('wantedMarkets', () => {
  const perps = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3 });
  const wanted = wantedMarkets(perps);

  it('follows every market of the ranked lists, once, and the funding lists apart', () => {
    const ids = new Set([
      ...perps.largest.byVolume.rows.map((r) => r.id),
      ...perps.largest.byOi.rows.map((r) => r.id),
      ...perps.moves.gainers.map((r) => r.id),
      ...perps.moves.losers.map((r) => r.id),
      ...perps.funding.highest.map((r) => r.id),
      ...perps.funding.lowest.map((r) => r.id),
    ]);
    expect(new Set(wanted.price)).toEqual(ids);
    expect(wanted.price).toHaveLength(ids.size);
    expect(new Set(wanted.funding)).toEqual(new Set([...perps.funding.highest, ...perps.funding.lowest].map((r) => r.id)));
    expect(wanted.funding.length).toBeLessThanOrEqual(10);
    // The size the budget is written for: about 34 markets, 40 at most.
    expect(wanted.price.length).toBeGreaterThan(15);
    expect(wanted.price.length).toBeLessThanOrEqual(50);
  });

  it('is the same list from the same rows', () => {
    expect(wantedMarkets(buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3 }))).toEqual(wanted);
  });
});

describe('planPass', () => {
  const line = (readAt: number): PriceSeries => ({ t0: HOUR - 168 * H, readAt, open: 1, c: [1] });
  const group = (series: Record<string, PriceSeries>, wanted: Record<string, number>): StoredGroup<PriceSeries> => ({ at: NOW - 60_000, wanted, series });

  it('reads a market with no line first, then the least recently read', () => {
    const stored = group({ A: line(HOUR - H + 30_000), B: line(HOUR - 2 * H) }, { A: NOW, B: NOW });
    const plan = planPass(stored, ['A', 'B', 'NEW'], NOW);
    expect(plan.due).toEqual(['NEW', 'B', 'A']);
  });

  it('does not read a line read after the latest hh:01', () => {
    const stored = group({ A: line(HOUR + 90_000), B: line(HOUR + 10_000) }, { A: NOW, B: NOW });
    expect(planPass(stored, ['A', 'B'], NOW).due).toEqual(['B']);
  });

  it('keeps the line of a market that left the lists for 3 hours, and drops it after', () => {
    const stored = group({ GONE: line(NOW - H) }, { GONE: NOW - PERPS_SERIES_KEEP_MS + 60_000 });
    const kept = planPass(stored, ['X'], NOW);
    expect(Object.keys(kept.group.series)).toEqual(['GONE']);
    expect(kept.dropped).toEqual([]);

    const later = planPass(stored, ['X'], NOW + 2 * 60_000);
    expect(Object.keys(later.group.series)).toEqual([]);
    expect(later.dropped).toEqual(['GONE']);
    expect(later.group.wanted.GONE).toBeUndefined();
  });

  it('a market that comes back before the 3 hours keeps its line and its stamp is renewed', () => {
    const stored = group({ BACK: line(HOUR - H) }, { BACK: NOW - 2 * H });
    const plan = planPass(stored, ['BACK'], NOW);
    expect(plan.group.series.BACK).toBeDefined();
    expect(plan.group.wanted.BACK).toBe(NOW);
  });

  it('drops a line not read for 3 hours even while the market is listed (its reads keep failing)', () => {
    const stored = group({ OLD: line(NOW - PERPS_SERIES_KEEP_MS - 1) }, { OLD: NOW });
    const plan = planPass(stored, ['OLD'], NOW);
    expect(plan.group.series.OLD).toBeUndefined();
    expect(plan.dropped).toEqual(['OLD']);
    expect(plan.due).toEqual(['OLD']);
  });

  it('starts from nothing when there is no copy', () => {
    const plan = planPass<PriceSeries>(null, ['A'], NOW);
    expect(plan.due).toEqual(['A']);
    expect(plan.group.wanted).toEqual({ A: NOW });
  });
});

describe('priceSeriesFromCandles', () => {
  it('turns 168 closed candles into closes from the first one, with the first open', () => {
    const line = priceSeriesFromCandles(fullCandles(), NOW, NOW);
    expect(line).not.toBeNull();
    expect(line?.t0).toBe(HOUR - 168 * H);
    expect(line?.c).toHaveLength(168);
    expect(line?.c[0]).toBe(100);
    expect(line?.c[167]).toBe(267);
    expect(line?.open).toBe(99);
    expect(line?.readAt).toBe(NOW);
  });

  it('leaves the hour in progress out', () => {
    const line = priceSeriesFromCandles([...fullCandles(), candle(HOUR, 500, 600)], NOW, NOW);
    expect(line?.c).toHaveLength(168);
    expect(line?.c).not.toContain(600);
  });

  it('keeps a gap in the middle as null and never fills it', () => {
    const candles = fullCandles().filter((_, i) => i !== 10 && i !== 11);
    const line = priceSeriesFromCandles(candles, NOW, NOW);
    expect(line?.c).toHaveLength(168);
    expect(line?.c[10]).toBeNull();
    expect(line?.c[11]).toBeNull();
    expect(pointsOf(line?.c ?? [])).toBe(166);
  });

  it('starts at the first candle there is (a market listed 30 hours ago), without padding before it', () => {
    const candles = fullCandles().slice(-30);
    const line = priceSeriesFromCandles(candles, NOW, NOW);
    expect(line?.t0).toBe(HOUR - 30 * H);
    expect(line?.c).toHaveLength(30);
  });

  it('is null with no candle, or with a first candle that has no usable open', () => {
    expect(priceSeriesFromCandles([], NOW, NOW)).toBeNull();
    expect(priceSeriesFromCandles([candle(HOUR - H, 0, 5)], NOW, NOW)).toBeNull();
    expect(priceSeriesFromCandles([{ t: HOUR - H, o: 'x', c: '5' }], NOW, NOW)).toBeNull();
  });

  it('ignores candles outside the 7 days', () => {
    const line = priceSeriesFromCandles([candle(HOUR - 200 * H, 1, 1), ...fullCandles()], NOW, NOW);
    expect(line?.t0).toBe(HOUR - 168 * H);
  });

  it('a candle with a zero or broken close is a gap', () => {
    const candles = fullCandles();
    candles[5] = { t: candles[5].t, o: '1', c: '0' };
    expect(priceSeriesFromCandles(candles, NOW, NOW)?.c[5]).toBeNull();
  });
});

describe('priceSeriesFromCandles, hourly volume', () => {
  const withVolume = () => fullCandles().map((c) => ({ ...c, v: '12.3456' }));

  it('keeps the volume of each hour: base volume x close, thousands of dollars, 3 figures', () => {
    const line = priceSeriesFromCandles(withVolume(), NOW, NOW);
    expect(line?.vUsdK).toHaveLength(168);
    // 12.3456 x 100 = 1,234.56 $, then 12.3456 x 267 = 3,296.3 $.
    expect(line?.vUsdK?.[0]).toBe(1.23);
    expect(line?.vUsdK?.[167]).toBe(3.3);
  });

  it('a missing hour is null, never 0, and a candle with no trade is 0', () => {
    const candles = withVolume().filter((_, i) => i !== 10);
    candles[0] = { ...candles[0], v: '0.0' };
    const line = priceSeriesFromCandles(candles, NOW, NOW);
    expect(line?.vUsdK?.[10]).toBeNull();
    expect(line?.vUsdK?.[0]).toBe(0);
  });

  it('leaves the hour still running out of the volume', () => {
    const line = priceSeriesFromCandles([...withVolume(), { ...candle(HOUR, 500, 600), v: '1000000' }], NOW, NOW);
    expect(line?.vUsdK).toHaveLength(168);
    expect(Math.max(...(line?.vUsdK ?? []).map((v) => v ?? 0))).toBe(3.3);
  });

  it('has no volume field when no candle has a usable volume', () => {
    expect(priceSeriesFromCandles(fullCandles(), NOW, NOW)).not.toHaveProperty('vUsdK');
    expect(priceSeriesFromCandles(fullCandles().map((c) => ({ ...c, v: 'x' })), NOW, NOW)).not.toHaveProperty('vUsdK');
  });
});

describe('fundingSeriesFromRows', () => {
  const row = (hour: number, rate: string, jitter = 39) => ({ time: hour + jitter, fundingRate: rate });

  it('keeps the rate paid at the start of each hour, the hour just started included', () => {
    const rows = Array.from({ length: 169 }, (_, i) => row(HOUR - (168 - i) * H, String(i / 1e6)));
    const line = fundingSeriesFromRows(rows, NOW, NOW);
    expect(line?.t0).toBe(HOUR - 168 * H);
    expect(line?.f).toHaveLength(169);
    expect(line?.f[168]).toBeCloseTo(168 / 1e6);
  });

  it('keeps a rate of 0 and a negative rate, and a missing hour is null', () => {
    const line = fundingSeriesFromRows([row(HOUR - 3 * H, '0'), row(HOUR - 2 * H, '-0.0000125'), row(HOUR, '0.00001')], NOW, NOW);
    expect(line?.f).toEqual([0, -0.0000125, null, 0.00001]);
  });

  it('is null with no row, and ignores unreadable rates', () => {
    expect(fundingSeriesFromRows([], NOW, NOW)).toBeNull();
    expect(fundingSeriesFromRows([row(HOUR, 'nope')], NOW, NOW)).toBeNull();
  });
});

describe('change7d', () => {
  it('is mark over the first open, minus 1', () => {
    expect(change7d(110, { open: 100, hours: 168 })).toBeCloseTo(0.1);
    expect(change7d(90, { open: 100, hours: CHG7D_MIN_HOURS })).toBeCloseTo(-0.1);
  });

  it('is null when the line is shorter than 6 days, missing, or the mark or the open is unusable', () => {
    expect(change7d(110, { open: 100, hours: CHG7D_MIN_HOURS - 1 })).toBeNull();
    expect(change7d(110, undefined)).toBeNull();
    expect(change7d(null, { open: 100, hours: 168 })).toBeNull();
    expect(change7d(110, { open: 0, hours: 168 })).toBeNull();
  });
});

describe('priceSpanHours', () => {
  it('counts from the first candle to the last closed hour of the read, a market that did not trade in the last hours included', () => {
    expect(priceSpanHours({ t0: HOUR - 168 * H, readAt: NOW })).toBe(168);
    expect(priceSpanHours({ t0: HOUR - 30 * H, readAt: NOW })).toBe(30);
    expect(priceSpanHours({ t0: HOUR + 5 * H, readAt: NOW })).toBe(0);
  });
});

describe('chg7d in the rows', () => {
  const first = FULL_NATIVE[0].universe[0].name;
  const markPx = Number(FULL_NATIVE[1][0].markPx);

  it('is filled for a market with a 7 day line and null for the others', () => {
    const rows = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3, opens: new Map([[first, { open: markPx / 1.25, hours: 168 }]]) }).rows;
    expect(rows.find((r) => r.id === first)?.chg7d).toBeCloseTo(0.25);
    expect(rows.filter((r) => r.chg7d !== null)).toHaveLength(1);
  });

  it('is null for a line under 6 days, and without any line', () => {
    const young = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3, opens: new Map([[first, { open: markPx / 2, hours: 100 }]]) }).rows;
    expect(young.every((r) => r.chg7d === null)).toBe(true);
    expect(buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3 }).rows.every((r) => r.chg7d === null)).toBe(true);
  });

  it('shows in the ranked lists of the Overview, which hold the same rows', () => {
    const top = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3 }).largest.byVolume.rows[0];
    const rows = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3, opens: new Map([[top.id, { open: (top.markPx as number) / 1.1, hours: 168 }]]) });
    expect(rows.largest.byVolume.rows[0].chg7d).toBeCloseTo(0.1);
  });
});
