/**
 * The Liquidations tab's figures from small hand-made rows: sums that add up, the side-less events kept
 * apart, the size classes' edges, the busiest minutes, scopes by DEX prefix, zero events, and the statuses.
 * (The deduplication, the future filter and the SQL itself run on a real Postgres: tests/db.)
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { CASCADE_FLOOR_USD, CASCADE_LIMIT, LIQUIDATIONS_PERIODS, SIZE_BOUNDS_USD } from '../../../src/constants/perps.liquidations';
import type { BucketAggregate, ClassAggregate, CoinAggregate, MarketLiquidationsView, MinuteAggregate } from '../../../src/contracts/perps/liquidations';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import {
  buildByMarket,
  buildCascades,
  buildChart,
  buildClasses,
  buildLiquidations,
  buildMarketLiquidations,
  buildSides,
  buildTop,
  buildTotals,
  dexOfCoin,
  isHip3Coin,
} from '../../../src/services/perps/perps.liquidations-page';
import { PAGE_AT, pageView, recordedCoins } from '../../fixtures/perps/liquidations-page-inputs';

const coin = (name: string, o: Partial<CoinAggregate> = {}): CoinAggregate => ({
  coin: name,
  events: 0,
  volumeUsd: 0,
  largestUsd: 0,
  longCount: 0,
  longUsd: 0,
  shortCount: 0,
  shortUsd: 0,
  noSideCount: 0,
  noSideUsd: 0,
  ...o,
});

/** BTC: 3 events (2 long 1 short), xyz:SOXL: 2 events (1 short, 1 with no side), @107 (spot): 1 event with no side. */
const BTC = coin('BTC', { events: 3, volumeUsd: 1_000, largestUsd: 600, longCount: 2, longUsd: 700, shortCount: 1, shortUsd: 300 });
const SOXL = coin('xyz:SOXL', { events: 2, volumeUsd: 500, largestUsd: 400, shortCount: 1, shortUsd: 400, noSideCount: 1, noSideUsd: 100 });
const SPOT = coin('@107', { events: 1, volumeUsd: 50, largestUsd: 50, noSideCount: 1, noSideUsd: 50 });

describe('scopes by DEX prefix', () => {
  it('puts a market with a prefix in HIP-3 and any other in native', () => {
    expect(isHip3Coin('xyz:SOXL')).toBe(true);
    expect(isHip3Coin('BTC')).toBe(false);
    expect(isHip3Coin('@107')).toBe(false);
    expect(dexOfCoin('xyz:SOXL')).toBe('xyz');
    expect(dexOfCoin('BTC')).toBeNull();
  });

  it('lists a scope\'s markets only, largest volume first, and the three scopes add up', () => {
    const all = buildByMarket([SPOT, SOXL, BTC], 'all', null).rows;
    expect(all.map((r) => r.market)).toEqual(['BTC', 'xyz:SOXL', '@107']);
    expect(buildByMarket([SPOT, SOXL, BTC], 'native', null).rows.map((r) => r.market)).toEqual(['BTC', '@107']);
    const hip3 = buildByMarket([SPOT, SOXL, BTC], 'hip3', null).rows;
    expect(hip3.map((r) => [r.market, r.dex])).toEqual([['xyz:SOXL', 'xyz']]);
    expect(hip3[0].share).toBe(1);
    expect(all.reduce((n, r) => n + (r.share ?? 0), 0)).toBeCloseTo(1, 10);
  });

  it('breaks a tie of volume by name, so the order never moves between two reads', () => {
    const rows = buildByMarket([coin('B', { events: 1, volumeUsd: 5 }), coin('A', { events: 1, volumeUsd: 5 })], 'all', null).rows;
    expect(rows.map((r) => r.market)).toEqual(['A', 'B']);
  });
});

describe('totals and sides', () => {
  it('adds the markets up, the events with no side included, and recomputes the average', () => {
    expect(buildTotals([BTC, SOXL, SPOT])).toEqual({ events: 6, volumeUsd: 1_550, avgSizeUsd: 1_550 / 6, largestUsd: 600, markets: 3 });
  });

  it('counts the events with no side apart and keeps them out of the shares', () => {
    const sides = buildSides([BTC, SOXL, SPOT]);
    expect(sides.noSide).toEqual({ volumeUsd: 150, count: 2 });
    expect(sides.long).toEqual({ volumeUsd: 700, count: 2, share: 0.5, avgSizeUsd: 350 });
    expect(sides.short).toEqual({ volumeUsd: 700, count: 2, share: 0.5, avgSizeUsd: 350 });
    // Sides and no-side add up to the totals.
    expect(sides.long.volumeUsd + sides.short.volumeUsd + sides.noSide.volumeUsd).toBe(buildTotals([BTC, SOXL, SPOT]).volumeUsd);
    expect(sides.long.count + sides.short.count + sides.noSide.count).toBe(6);
  });

  it('gives no share and no average where the divisor is zero', () => {
    const onlyNoSide = buildSides([SPOT]);
    expect(onlyNoSide.long).toEqual({ volumeUsd: 0, count: 0, share: null, avgSizeUsd: null });
    expect(onlyNoSide.short.share).toBeNull();
  });

  it('with no event: zero events and dollars, no average, no largest, no share', () => {
    expect(buildTotals([])).toEqual({ events: 0, volumeUsd: 0, avgSizeUsd: null, largestUsd: null, markets: 0 });
    expect(buildSides([])).toEqual({
      long: { volumeUsd: 0, count: 0, share: null, avgSizeUsd: null },
      short: { volumeUsd: 0, count: 0, share: null, avgSizeUsd: null },
      noSide: { volumeUsd: 0, count: 0 },
    });
    expect(buildByMarket([], 'all', null)).toEqual({ rows: [] });
    // A market the database listed with no event is not a row.
    expect(buildByMarket([coin('BTC')], 'all', null).rows).toEqual([]);
  });
});

describe('liquidated volume over open interest', () => {
  it('divides by the open interest, and is null without one, with a zero one, or without any snapshot', () => {
    const rows = buildByMarket([BTC, SOXL, SPOT], 'all', { BTC: 10_000, 'xyz:SOXL': 0, '@107': null }).rows;
    expect(rows.map((r) => r.liqToOi)).toEqual([0.1, null, null]);
    expect(buildByMarket([BTC], 'all', null).rows[0].liqToOi).toBeNull();
    // A market the snapshot does not list.
    expect(buildByMarket([BTC], 'all', {}).rows[0].liqToOi).toBeNull();
  });
});

describe('size classes', () => {
  const rows = (...entries: Array<[number, boolean, number, number, number]>): ClassAggregate[] =>
    entries.map(([index, hip3, events, volumeUsd, largestUsd]) => ({ index, hip3, events, volumeUsd, largestUsd }));

  it('returns the bounds, seven classes with an open top, and the edges of each', () => {
    const classes = buildClasses([], 'all');
    expect(classes.boundsUsd).toEqual([...SIZE_BOUNDS_USD]);
    expect(classes.rows).toHaveLength(SIZE_BOUNDS_USD.length + 1);
    expect(classes.rows[0]).toMatchObject({ fromUsd: 0, toUsd: 10 });
    expect(classes.rows[1]).toMatchObject({ fromUsd: 10, toUsd: 100 });
    expect(classes.rows[6]).toMatchObject({ fromUsd: 1_000_000, toUsd: null });
  });

  it('with no event: every class is empty, its largest and its shares null', () => {
    for (const row of buildClasses([], 'all').rows) {
      expect(row).toMatchObject({ events: 0, volumeUsd: 0, largestUsd: null, shareOfEvents: null, shareOfVolume: null });
    }
  });

  it('adds the two sides of the table for "all", and keeps one side for a scope', () => {
    const data = rows([1, false, 10, 500, 90], [1, true, 5, 200, 80], [6, false, 1, 2_000_000, 2_000_000]);
    const all = buildClasses(data, 'all');
    expect(all.rows[1]).toMatchObject({ events: 15, volumeUsd: 700, largestUsd: 90 });
    expect(all.rows[6]).toMatchObject({ events: 1, largestUsd: 2_000_000 });
    expect(all.rows[1].shareOfEvents).toBeCloseTo(15 / 16, 10);
    expect(buildClasses(data, 'hip3').rows[1]).toMatchObject({ events: 5, shareOfEvents: 1 });
    expect(buildClasses(data, 'native').rows[6].events).toBe(1);
    expect(buildClasses(data, 'hip3').rows[6].events).toBe(0);
  });
});

describe('busiest minutes', () => {
  const minute = (n: number, usd: number): MinuteAggregate => ({ startMs: n * 60_000, volumeUsd: usd, count: 3, longUsd: usd, shortUsd: 0, topMarket: 'BTC', topMarketUsd: usd });

  it('lists the minutes at or above the floor, largest first, with the floor in the answer', () => {
    const cascades = buildCascades([minute(1, CASCADE_FLOOR_USD - 1), minute(2, CASCADE_FLOOR_USD), minute(3, 3_000_000)]);
    expect(cascades.floorUsd).toBe(CASCADE_FLOOR_USD);
    expect(cascades.limit).toBe(CASCADE_LIMIT);
    expect(cascades.rows.map((r) => r.startMs)).toEqual([3 * 60_000, 2 * 60_000]);
    expect(cascades.rows[0]).toMatchObject({ endMs: 4 * 60_000, topMarket: { market: 'BTC', volumeUsd: 3_000_000 } });
  });

  it('keeps 20 at most, and the later of two equal minutes first', () => {
    const many = Array.from({ length: 30 }, (_, i) => minute(i, 2_000_000));
    const cascades = buildCascades(many);
    expect(cascades.rows).toHaveLength(CASCADE_LIMIT);
    expect(cascades.rows[0].startMs).toBe(29 * 60_000);
  });

  it('has no top market when the database gave none, and is empty with no minute', () => {
    expect(buildCascades([{ ...minute(1, 2_000_000), topMarket: null, topMarketUsd: null }]).rows[0].topMarket).toBeNull();
    expect(buildCascades([]).rows).toEqual([]);
  });
});

describe('timeline', () => {
  const step = 30;
  const stepMs = step * 60_000;
  const bucket = (t: number, hip3: boolean, o: Partial<BucketAggregate> = {}): BucketAggregate => ({
    hip3,
    t,
    longUsd: 0,
    shortUsd: 0,
    noSideUsd: 0,
    longCount: 0,
    shortCount: 0,
    noSideCount: 0,
    ...o,
  });

  it('has one bucket per step from the one that holds the start to the one that holds the end, quiet ones with zeros', () => {
    const from = 10 * stepMs + 5 * 60_000;
    const to = 13 * stepMs + 1;
    const chart = buildChart([bucket(10 * stepMs, false, { longUsd: 5, longCount: 1 }), bucket(13 * stepMs, true, { shortUsd: 7, shortCount: 2 })], 'all', from, to, step);
    expect(chart.buckets.map((b) => b.t)).toEqual([10, 11, 12, 13].map((n) => n * stepMs));
    expect(chart.buckets[0]).toMatchObject({ longUsd: 5, longCount: 1 });
    expect(chart.buckets[1]).toEqual({ t: 11 * stepMs, longUsd: 0, shortUsd: 0, noSideUsd: 0, longCount: 0, shortCount: 0, noSideCount: 0 });
    expect(chart).toMatchObject({ stepMinutes: step, fromMs: from, toMs: to });
  });

  it('adds the two sides of the table for "all" and keeps the side-less events in their own fields', () => {
    const rows = [bucket(0, false, { longUsd: 5, noSideUsd: 1, noSideCount: 1 }), bucket(0, true, { longUsd: 2, shortUsd: 3, shortCount: 1 })];
    expect(buildChart(rows, 'all', 0, 1, step).buckets[0]).toMatchObject({ longUsd: 7, shortUsd: 3, noSideUsd: 1, shortCount: 1, noSideCount: 1 });
    expect(buildChart(rows, 'native', 0, 1, step).buckets[0]).toMatchObject({ longUsd: 5, shortUsd: 0 });
    expect(buildChart(rows, 'hip3', 0, 1, step).buckets[0]).toMatchObject({ longUsd: 2, shortUsd: 3 });
  });

  it('with no event is all zeros, not empty', () => {
    const chart = buildChart([], 'all', 0, 2 * stepMs, step);
    expect(chart.buckets).toHaveLength(3);
    expect(chart.buckets.every((b) => b.longUsd === 0 && b.longCount === 0)).toBe(true);
  });
});

describe('the largest events', () => {
  it('lists the largest first, at most the limit', () => {
    const row = (usd: number) => ({ timeMs: 1, market: 'BTC', side: 'Long' as const, notionalUsd: usd, fillPx: 1, markPx: 1, method: 'market', user: '0x0' });
    expect(buildTop([row(1), row(5), row(3)], 2).rows.map((r) => r.notionalUsd)).toEqual([5, 3]);
    expect(buildTop([], 20)).toEqual({ limit: 20, rows: [] });
  });
});

describe('the answer of a period and a scope', () => {
  it('has the eight blocks, all ok on a fresh copy, with the read time of the copy', () => {
    const view = pageView('24h');
    const answer = buildLiquidations(view, 'all', PAGE_AT + 20_000);
    expect(answer).toMatchObject({ period: '24h', scope: 'all', window: { fromMs: view.fromMs, toMs: PAGE_AT }, updatedAt: PAGE_AT + 20_000 });
    for (const key of ['totals', 'sides', 'classes', 'top', 'cascades', 'chart', 'quality'] as const) {
      expect(answer[key]).toMatchObject({ status: 'ok', readAt: PAGE_AT, source: ['liquidterminal'] });
    }
    // The market table also leans on the snapshot's open interest: its read time and source count too.
    expect(answer.byMarket).toMatchObject({ status: 'ok', readAt: PAGE_AT - 2_000, source: ['liquidterminal', 'hyperliquid'] });
  });

  it('keeps the totals, the sides and the market table of a scope consistent with one another', () => {
    const answer = buildLiquidations(pageView('24h'), 'all', PAGE_AT);
    const totals = answer.totals.data!;
    const sides = answer.sides.data!;
    const rows = answer.byMarket.data!.rows;
    expect(totals.events).toBe(rows.reduce((n, r) => n + r.events, 0));
    expect(totals.volumeUsd).toBeCloseTo(rows.reduce((n, r) => n + r.volumeUsd, 0), 4);
    expect(sides.long.count + sides.short.count + sides.noSide.count).toBe(totals.events);
    // The recorded markets are rounded to the cent one by one: the parts and the total agree within a dollar.
    expect(Math.abs(sides.long.volumeUsd + sides.short.volumeUsd + sides.noSide.volumeUsd - totals.volumeUsd)).toBeLessThan(1);
    expect(totals.largestUsd).toBe(Math.max(...recordedCoins().map((c) => c.largestUsd)));
  });

  it('native and HIP-3 add up to all', () => {
    const view = pageView('24h');
    const all = buildLiquidations(view, 'all', PAGE_AT);
    const native = buildLiquidations(view, 'native', PAGE_AT);
    const hip3 = buildLiquidations(view, 'hip3', PAGE_AT);
    expect(native.totals.data!.events + hip3.totals.data!.events).toBe(all.totals.data!.events);
    expect(native.totals.data!.volumeUsd + hip3.totals.data!.volumeUsd).toBeCloseTo(all.totals.data!.volumeUsd, 4);
    expect(hip3.byMarket.data!.rows.every((r) => r.dex === 'xyz')).toBe(true);
    expect(native.byMarket.data!.rows.every((r) => r.dex === null)).toBe(true);
    const sum = (answer: typeof all) => answer.chart.data!.buckets.reduce((n, b) => n + b.longUsd + b.shortUsd + b.noSideUsd, 0);
    expect(sum(native) + sum(hip3)).toBeCloseTo(sum(all), 4);
  });

  it('turns stale after two of its periods, then says why', () => {
    const view = pageView('24h');
    const limit = 2 * LIQUIDATIONS_PERIODS['24h'].activeS * 1000;
    expect(buildLiquidations(view, 'all', PAGE_AT + limit).totals.status).toBe('ok');
    const stale = buildLiquidations(view, 'all', PAGE_AT + limit + 1);
    expect(stale.totals).toMatchObject({ status: 'stale', readAt: PAGE_AT, reasons: [PERPS_REASON.LIQUIDATIONS_STALE] });
  });

  it('is partial on the market table only when there is no open interest to divide by, and says so', () => {
    const answer = buildLiquidations(pageView('24h', { oiUsd: null, oiReadAt: null }), 'all', PAGE_AT);
    expect(answer.byMarket).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.LIQUIDATIONS_OI_NO_COPY] });
    expect(answer.byMarket.data!.rows.every((r) => r.liqToOi === null)).toBe(true);
    expect(answer.totals.status).toBe('ok');
  });

  it('carries what the table says about itself: the future rows left out and the lag', () => {
    const quality = { futureRows: { count: 13, volumeUsd: 2_495_750.84 }, lastEventAt: PAGE_AT - 90_000, ingestLagS: 90 };
    expect(buildLiquidations(pageView('24h', { quality }), 'all', PAGE_AT).quality.data).toEqual(quality);
  });

  it('with no event at all: zero events, every ratio null, a zero timeline, no list', () => {
    const view = pageView('1h', { coins: [], classes: [], buckets: [], top: { all: [], native: [], hip3: [] }, cascades: { all: [], native: [], hip3: [] }, oiUsd: {} });
    const answer = buildLiquidations(view, 'all', PAGE_AT);
    expect(answer.totals.data).toEqual({ events: 0, volumeUsd: 0, avgSizeUsd: null, largestUsd: null, markets: 0 });
    expect(answer.sides.data!.long.share).toBeNull();
    expect(answer.byMarket.data!.rows).toEqual([]);
    expect(answer.classes.data!.rows.every((r) => r.events === 0 && r.largestUsd === null)).toBe(true);
    expect(answer.top.data!.rows).toEqual([]);
    expect(answer.cascades.data!.rows).toEqual([]);
    expect(answer.chart.data!.buckets).toHaveLength(61);
    expect(answer.chart.data!.buckets.every((b) => b.longUsd === 0)).toBe(true);
  });

  it('is a JSON that parses back to what the contract says', () => {
    const { perpsLiquidationsSchema } = require('../../../src/contracts/perps/liquidations') as typeof import('../../../src/contracts/perps/liquidations');
    for (const scope of ['all', 'native', 'hip3'] as const) {
      for (const period of ['1h', '24h', '7d', '30d'] as const) {
        const answer = buildLiquidations(pageView(period), scope, PAGE_AT);
        expect(perpsLiquidationsSchema.parse(JSON.parse(JSON.stringify(answer)))).toEqual(answer);
      }
    }
  });
});

describe('the answer for one market', () => {
  const view = (o: Partial<MarketLiquidationsView> = {}): MarketLiquidationsView => ({
    market: 'BTC',
    window: '24h',
    computedAt: PAGE_AT,
    fromMs: PAGE_AT - 86_400_000,
    stepMinutes: 30,
    lastEventAt: PAGE_AT - 4_000,
    coin: BTC,
    buckets: [],
    top: [],
    ...o,
  });

  it('has the totals and sides of the market, and a timeline of zeros over the whole window', () => {
    const answer = buildMarketLiquidations(view(), PAGE_AT + 1_000);
    expect(answer).toMatchObject({ market: 'BTC', window: '24h' });
    expect(answer.totals.data).toMatchObject({ events: 3, volumeUsd: 1_000, largestUsd: 600, markets: 1 });
    expect(answer.sides.data!.long.share).toBeCloseTo(0.7, 10);
    expect(answer.chart.data!.buckets.length).toBeGreaterThan(48);
    expect(answer.totals.status).toBe('ok');
  });

  it('with no event: zero events, no average, no largest', () => {
    const answer = buildMarketLiquidations(view({ coin: null }), PAGE_AT);
    expect(answer.totals.data).toEqual({ events: 0, volumeUsd: 0, avgSizeUsd: null, largestUsd: null, markets: 0 });
  });

  it('is stale after two TTLs of its window', () => {
    expect(buildMarketLiquidations(view(), PAGE_AT + 120_000).totals.status).toBe('ok');
    expect(buildMarketLiquidations(view(), PAGE_AT + 120_001).totals.status).toBe('stale');
    expect(buildMarketLiquidations(view({ window: '7d' }), PAGE_AT + 600_000).totals.status).toBe('ok');
  });
});
