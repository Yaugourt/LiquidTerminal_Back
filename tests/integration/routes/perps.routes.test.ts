/**
 * GET /perps/markets and GET /perps/overview, through the real snapshot service
 * and the real HIP-3 universe service, with Redis and the two liquidation
 * services (our database) as the only fakes: the copies the background loops
 * keep are what a request is built from, and nothing else is reachable.
 *
 * The recorded answers `tests/fixtures/perps/markets-response-2026-11-21.json`
 * and `overview-response-2026-11-21.json` (and `series-response-2026-11-21.json` for
 * `GET /perps/series`) are what the routes sent for the
 * mockup's reading of 2026-11-21 (the liquidation figures are made up to the
 * mockup's shape, see `liquidations-inputs.ts`). The front checks its types
 * against them. Set UPDATE_PERPS_FIXTURES=1 to record them again.
 */
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { marketsResponseSchema } from '../../../src/contracts/perps/markets-response';
import { perpsOverviewSchema } from '../../../src/contracts/perps/overview';
import { perpsSeriesSchema } from '../../../src/contracts/perps/series';
import { chartResult, statsResult } from '../../fixtures/perps/liquidations-inputs';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { feesHistory, overviewHistory } from '../../fixtures/perps/history-inputs';
import { seriesCopies, seriesStoreEntries } from '../../fixtures/perps/series-inputs';
import { referenceStoreEntries } from '../../fixtures/perps/reference-inputs';
import { orderCostStoreEntry } from '../../fixtures/perps/order-cost-inputs';
import { twapStoreEntry } from '../../fixtures/perps/twap-inputs';

const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: pass }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

/** The liquidation views read our own database through these pools: none is reachable here, and no request reaches them. */
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

/** The whole of Redis for this test: a request may read the two keys of the native copy, the HIP-3 copy, the two series copies, the two reference copies (caps, categories) and the two values the view scheduler keeps (order cost, TWAP), nothing else. */
const mockStore = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    // What the view scheduler reads the order cost and the TWAP figures with (`<key>:swr`); it never computes here.
    isHealthy: () => true,
    getClient: () => ({ get: async (key: string) => mockStore.get(key) ?? null }),
  },
}));

/** The time of the latest liquidation recorded, 4 seconds before the reading. */
const mockReadQuality = jest.fn(async () => ({ futureRows: 0, futureVolumeUsd: 0, lastEventAt: Date.now() - 4_000 }));
jest.mock('../../../src/repositories/prisma/perps-liquidations.repository', () => ({
  PerpsLiquidationsRepository: class {
    readQuality = mockReadQuality;
  },
}));

/** Our database, as the liquidation services of the Liquidations page see it. */
const mockGetStats = jest.fn();
const mockGetChart = jest.fn();
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({
  HistoricalStatsService: { getInstance: () => ({ getStats: (...args: unknown[]) => mockGetStats(...args) }) },
}));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({
  HistoricalChartService: { getInstance: () => ({ getChart: (...args: unknown[]) => mockGetChart(...args) }) },
}));

/** Our own samples (`metric_snapshots`), as the metrics client reads them: the rows of the last `hours` hours. */
const mockHistory = new Map<string, Array<{ time: number; value: number; meta: Record<string, number> | null }>>();
const mockGetHistory = jest.fn(async (metric: string, hours: number) =>
  (mockHistory.get(metric) ?? []).filter((row) => row.time >= Date.now() - hours * 3_600_000)
);
jest.mock('../../../src/clients/metrics/metrics-snapshot.client', () => ({
  MetricsSnapshotClient: { getInstance: () => ({ getHistory: (...args: [string, number]) => mockGetHistory(...args) }) },
}));

const RECORDED_AT = Date.UTC(2026, 10, 21, 9, 41, 30);
const MARKETS_FIXTURE = path.join(__dirname, '../../fixtures/perps/markets-response-2026-11-21.json');
const OVERVIEW_FIXTURE = path.join(__dirname, '../../fixtures/perps/overview-response-2026-11-21.json');
const SERIES_FIXTURE = path.join(__dirname, '../../fixtures/perps/series-response-2026-11-21.json');
let clock = RECORDED_AT;

function keepCopies(
  copies: { native?: boolean; hip3?: boolean; series?: boolean; reference?: boolean; views?: boolean } = { native: true, hip3: true, series: true, reference: true, views: true }
): void {
  mockStore.clear();
  // The order cost was read a minute before the reading, the TWAP view 20 seconds.
  if (copies.views) for (const [key, value] of [orderCostStoreEntry(clock), twapStoreEntry(clock)]) mockStore.set(key, value);
  if (copies.series) for (const [key, value] of seriesStoreEntries(seriesCopies(clock))) mockStore.set(key, value);
  // The caps were read 5 minutes before the reading, the categories 6.
  if (copies.reference) for (const [key, value] of referenceStoreEntries(clock - 5 * 60_000)) mockStore.set(key, value);
  if (copies.native) {
    mockStore.set('perp:raw_data', JSON.stringify(FULL_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 1_500));
  }
  if (copies.hip3) {
    mockStore.set('hip3:universe', JSON.stringify({ ...FULL_HIP3, readAt: clock - 40_000, liveAt: clock - 12_000, comparison: null }));
  }
}

/** A fresh app and fresh services each time: the snapshot memo and the HIP-3 copy in RAM start empty. */
function loadApp(): { app: express.Express; upstream: jest.Mock } {
  jest.resetModules();
  const upstream = jest.fn(() => {
    throw new Error('an upstream was called from a request');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream);
  jest.spyOn(BaseApiService.prototype, 'get').mockImplementation(upstream);
  const routes = (require('../../../src/routes/perps/perps.routes') as typeof import('../../../src/routes/perps/perps.routes')).default;
  const app = express();
  app.use('/perps', routes);
  return { app, upstream };
}

/** The history of the reading: a month of fees samples (the HIP-3 part from the 14th) and a day and more of the two Overview series. */
function keepHistory(): void {
  mockHistory.clear();
  mockHistory.set('total_fees_24h', feesHistory(clock, Date.UTC(2026, 10, 14)));
  mockHistory.set('perps_ov_volume24h', overviewHistory(clock, 17_000_000_000));
  mockHistory.set('perps_ov_oi', overviewHistory(clock, 10_300_000_000));
}

beforeEach(() => {
  clock = RECORDED_AT;
  keepHistory();
  mockGetHistory.mockClear();
  mockGetStats.mockReset().mockImplementation(async () => statsResult({}, clock - 5_000));
  mockGetChart.mockReset().mockImplementation(async () => chartResult(clock - 5_000));
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /perps/markets', () => {
  it('serves the 354 tradable markets, the recorded answer, and reaches no upstream', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/markets');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.success).toBe(true);
    expect(marketsResponseSchema.safeParse(res.body.data).error).toBeUndefined();
    expect(res.body.data).toMatchObject({ status: 'ok', reasons: [], updatedAt: RECORDED_AT, readAt: RECORDED_AT - 12_000 });
    expect(res.body.data.rows).toHaveLength(354);
    expect(upstream).not.toHaveBeenCalled();

    if (process.env.UPDATE_PERPS_FIXTURES === '1') writeFileSync(MARKETS_FIXTURE, JSON.stringify(res.body));
    expect(res.body).toEqual(JSON.parse(readFileSync(MARKETS_FIXTURE, 'utf8')));
  });

  it('does not touch Redis for anything but the copies, whatever the number of requests', async () => {
    keepCopies();
    const { app } = loadApp();
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => request(app).get('/perps/markets')));
    // The fake has no `set`, no `publish`, no `subscribe`: any other call would have made these a 500.
    expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 200, 200]);
  });

  it('answers 200 with the native rows and status partial when the HIP-3 copy is missing', async () => {
    keepCopies({ native: true });
    const { app } = loadApp();
    const res = await request(app).get('/perps/markets');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'partial', reasons: ['HIP3_UNIVERSE_NO_COPY'], readAt: RECORDED_AT - 1_500 });
    expect(res.body.data.rows).toHaveLength(179);
    expect(res.body.data.rows.every((row: { dex: string | null }) => row.dex === null)).toBe(true);
    expect(marketsResponseSchema.safeParse(res.body.data).success).toBe(true);
  });

  it('answers 200 with the HIP-3 rows and status partial when the native copy is missing', async () => {
    keepCopies({ hip3: true });
    const { app } = loadApp();
    const res = await request(app).get('/perps/markets');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'partial', reasons: ['NATIVE_CONTEXTS_NO_COPY'] });
    expect(res.body.data.rows).toHaveLength(175);
  });

  it('answers 503 with a machine code when no copy exists at all', async () => {
    keepCopies({});
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/markets');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ success: false, error: 'Perps markets not available yet', code: 'PERPS_MARKETS_UNAVAILABLE' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('marks the answer stale when a copy is older than three times its cadence', async () => {
    keepCopies();
    mockStore.set('perp:raw_data:updated_at', String(clock - 4 * 60_000));
    const { app } = loadApp();
    const res = await request(app).get('/perps/markets');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'stale', reasons: ['NATIVE_CONTEXTS_STALE'], readAt: RECORDED_AT - 4 * 60_000 });
    expect(res.body.data.rows).toHaveLength(354);
  });

  it('filters by DEX (repeatable, `native` for the main one) and by category', async () => {
    keepCopies();
    const { app } = loadApp();
    const ids = (body: { data: { rows: Array<{ id: string }> } }): string[] => body.data.rows.map((r) => r.id);

    const xyz = (await request(app).get('/perps/markets?dex=xyz')).body;
    expect(ids(xyz).length).toBeGreaterThan(0);
    expect(ids(xyz).every((id) => id.startsWith('xyz:'))).toBe(true);

    expect((await request(app).get('/perps/markets?dex=native')).body.data.rows).toHaveLength(179);
    const both = (await request(app).get('/perps/markets?dex=native&dex=xyz')).body;
    expect(ids(both)).toHaveLength(179 + ids(xyz).length);
    // 179 native markets and the 7 HIP-3 markets Hyperliquid lists as crypto (6 on para, 1 on io); the case of the query does not matter.
    expect((await request(app).get('/perps/markets?category=crypto')).body.data.rows).toHaveLength(186);
    expect((await request(app).get('/perps/markets?category=Crypto&dex=para')).body.data.rows).toHaveLength(6);
    expect((await request(app).get('/perps/markets?dex=xyz&category=crypto')).body.data.rows).toEqual([]);
    expect(ids((await request(app).get('/perps/markets?category=commodities')).body)).toHaveLength(9);
    expect((await request(app).get('/perps/markets?category=other')).body.data.rows).toHaveLength(2);
    // The ids of the answer are the same snapshot's: the filter changes the rows, not the figures' source.
    expect(xyz.data.seq).toBe(both.data.seq);
  });

  it('refuses a malformed filter before reading anything', async () => {
    keepCopies();
    const { app } = loadApp();
    for (const query of ['dex=', 'dex=a%20b', `dex=${'x'.repeat(33)}`, 'category=', `category=${'x'.repeat(41)}`]) {
      const res = await request(app).get(`/perps/markets?${query}`);
      expect(res.status).toBe(400);
    }
  });

  it('gives an ETag and answers 304 with no body to a client that already has it', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/markets');
    const etag = first.headers.etag;
    expect(etag).toBe(`W/"perps-markets-${first.body.data.seq}.0"`);
    expect(first.headers['cache-control']).toBe('no-cache');

    const again = await request(app).get('/perps/markets').set('If-None-Match', etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');

    const other = await request(app).get('/perps/markets?dex=xyz').set('If-None-Match', etag);
    expect(other.status).toBe(200);
    expect(other.headers.etag).not.toBe(etag);

    // A new snapshot has a new ETag.
    clock += 2_000;
    const next = await request(app).get('/perps/markets').set('If-None-Match', etag);
    expect(next.status).toBe(200);
    expect(next.body.data.seq).toBeGreaterThan(first.body.data.seq);
  });

  it('serves the same seq to every request of one snapshot window', async () => {
    keepCopies();
    const { app } = loadApp();
    const [a, b] = await Promise.all([request(app).get('/perps/markets'), request(app).get('/perps/markets?dex=xyz')]);
    expect(a.body.data.seq).toBe(b.body.data.seq);
  });
});

describe('GET /perps/markets, cap and category fields', () => {
  it('fills the caps, the at-cap flag and the category from the copies, and says when they were read', async () => {
    keepCopies();
    const { app } = loadApp();
    const { data } = (await request(app).get('/perps/markets')).body;
    expect(data).toMatchObject({ capsReadAt: RECORDED_AT - 5 * 60_000, categoriesReadAt: RECORDED_AT - 6 * 60_000 });
    const row = (id: string) => data.rows.find((r: { id: string }) => r.id === id);
    // A HIP-3 market: its cap, the share of it used now, in percent; not at its cap.
    expect(row('xyz:XYZ100')).toMatchObject({ capUsd: 1_000_000_000, atCap: false, category: 'indices' });
    expect(row('xyz:XYZ100').capUsedPct).toBeCloseTo((351_265_352 / 1_000_000_000) * 100, 3);
    // A native market has no cap in dollars; it is at its cap or not.
    expect(row('BTC')).toMatchObject({ capUsd: null, capUsedPct: null, atCap: false, category: 'crypto' });
    expect(row('RESOLV')).toMatchObject({ capUsd: null, capUsedPct: null, atCap: true, category: 'crypto' });
  });

  it('leaves every cap field and the HIP-3 categories null, and says so, when the copies are missing', async () => {
    keepCopies({ native: true, hip3: true, series: true });
    const { app } = loadApp();
    const { data } = (await request(app).get('/perps/markets')).body;
    expect(marketsResponseSchema.safeParse(data).error).toBeUndefined();
    expect(data).toMatchObject({ status: 'ok', capsReadAt: null, categoriesReadAt: null });
    expect(data.rows.every((r: { capUsd: null; capUsedPct: null; atCap: null }) => r.capUsd === null && r.capUsedPct === null && r.atCap === null)).toBe(true);
    // Natives are crypto whatever happens; a HIP-3 market's category is not known, not `other`.
    const categories = new Set(data.rows.map((r: { category: string | null }) => r.category));
    expect([...categories].sort()).toEqual(['crypto', null]);
  });
});

describe('GET /perps/overview', () => {
  it('serves every block, the recorded answer, and reaches no upstream', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/overview');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(perpsOverviewSchema.safeParse(res.body.data).error).toBeUndefined();
    const { data } = res.body;
    expect(data).toMatchObject({ updatedAt: RECORDED_AT, seq: RECORDED_AT });
    for (const name of ['ribbon', 'moves', 'funding', 'largest', 'categories', 'dexes', 'orderCost', 'liquidations', 'twapFlow', 'revenue']) {
      expect(data[name]).toMatchObject({ status: 'ok', reasons: [] });
      expect(data[name].data).not.toBeNull();
    }
    // The scheduler's two values: the order cost read a minute before, the TWAP view 20 s.
    expect(data.orderCost.readAt).toBe(RECORDED_AT - 60_000);
    expect(data.twapFlow.readAt).toBe(RECORDED_AT - 20_000);
    expect(data.ribbon.data.twap).toMatchObject({ complete: true, hours: 24 });
    expect(data.moves.readAt).toBe(RECORDED_AT - 12_000);
    // The caps are the oldest input of the two blocks that show them, the categories of theirs.
    expect(data.largest.readAt).toBe(RECORDED_AT - 5 * 60_000);
    expect(data.dexes.readAt).toBe(RECORDED_AT - 5 * 60_000);
    expect(data.categories.readAt).toBe(RECORDED_AT - 6 * 60_000);
    expect(data.liquidations.readAt).toBe(RECORDED_AT - 5_000);
    expect(upstream).not.toHaveBeenCalled();

    if (process.env.UPDATE_PERPS_FIXTURES === '1') writeFileSync(OVERVIEW_FIXTURE, JSON.stringify(res.body));
    expect(res.body).toEqual(JSON.parse(readFileSync(OVERVIEW_FIXTURE, 'utf8')));
  });

  it('is built from the same snapshot as /perps/markets: the same seq, and the same figures', async () => {
    keepCopies();
    const { app } = loadApp();
    const [markets, overview] = await Promise.all([request(app).get('/perps/markets'), request(app).get('/perps/overview')]);
    expect(overview.body.data.seq).toBe(markets.body.data.seq);
    expect(overview.body.data.updatedAt).toBe(markets.body.data.updatedAt);
    expect(overview.body.data.ribbon.data.markets.total).toBe(markets.body.data.rows.length);
    const ids = new Set(markets.body.data.rows.map((row: { id: string }) => row.id));
    expect(overview.body.data.largest.data.byVolume.rows.every((row: { id: string }) => ids.has(row.id))).toBe(true);

    clock += 2_000;
    const later = await Promise.all([request(app).get('/perps/markets'), request(app).get('/perps/overview')]);
    expect(later[0].body.data.seq).toBe(later[1].body.data.seq);
    expect(later[0].body.data.seq).toBeGreaterThan(markets.body.data.seq);
  });

  it('asks our database once for as many requests as come in, not once per request', async () => {
    keepCopies();
    const { app } = loadApp();
    await Promise.all(Array.from({ length: 20 }, () => request(app).get('/perps/overview')));
    clock += 2_000;
    await Promise.all(Array.from({ length: 20 }, () => request(app).get('/perps/overview')));
    clock += 2_000;
    await request(app).get('/perps/overview');
    // Three snapshots of 2 s, 41 requests: one read of each service, reused for 10 s.
    expect(mockGetStats).toHaveBeenCalledTimes(1);
    expect(mockGetChart).toHaveBeenCalledTimes(1);
  });

  it('serves native-only figures, partial, with the reason and null shares, when the HIP-3 copy is missing', async () => {
    keepCopies({ native: true, reference: true });
    const { app } = loadApp();
    const res = await request(app).get('/perps/overview');
    expect(res.status).toBe(200);
    expect(perpsOverviewSchema.safeParse(res.body.data).error).toBeUndefined();
    const { data } = res.body;
    for (const name of ['moves', 'funding']) {
      expect(data[name]).toMatchObject({ status: 'partial', reasons: ['HIP3_UNIVERSE_NO_COPY'], readAt: RECORDED_AT - 1_500 });
    }
    // The caps copy is there: it is the oldest input of the blocks that show it.
    for (const name of ['largest', 'dexes']) {
      expect(data[name]).toMatchObject({ status: 'partial', reasons: ['HIP3_UNIVERSE_NO_COPY'], readAt: RECORDED_AT - 5 * 60_000 });
    }
    // Natives alone are one category, and with no HIP-3 copy its share of the whole would be made up.
    expect(data.categories).toMatchObject({ status: 'partial', reasons: ['HIP3_UNIVERSE_NO_COPY'] });
    expect(data.categories.data.list).toHaveLength(1);
    expect(data.categories.data.list[0]).toMatchObject({ key: 'crypto', markets: 179, hip3VolumeUsd: null, volumeShare: null });
    expect(data.ribbon.data.volumeUsd.shares).toEqual({ native: null, hip3: null });
    expect(data.ribbon.data.markets).toMatchObject({ native: 179, hip3: null, total: null });
    expect(data.liquidations.status).toBe('ok');
  });

  it('serves largest and dexes without the caps, partial with the reason, and keeps the others ok', async () => {
    keepCopies({ native: true, hip3: true, series: true });
    const { app } = loadApp();
    const res = await request(app).get('/perps/overview');
    expect(res.status).toBe(200);
    expect(perpsOverviewSchema.safeParse(res.body.data).error).toBeUndefined();
    const { data } = res.body;
    for (const name of ['largest', 'dexes']) {
      expect(data[name]).toMatchObject({ status: 'partial', reasons: ['CAPS_NO_COPY'], readAt: RECORDED_AT - 12_000 });
    }
    expect(data.dexes.data.atCap).toBeNull();
    expect(data.dexes.data.byDex.every((d: { atCap: unknown }) => d.atCap === null)).toBe(true);
    // Without the categories copy the HIP-3 markets cannot be placed: the block is not made up.
    expect(data.categories).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: ['CATEGORIES_NO_COPY'], data: null });
    expect(data.moves).toMatchObject({ status: 'ok', reasons: [] });
  });

  it('marks the blocks that show the caps stale when the copy is older than 30 minutes, and reads from its time', async () => {
    keepCopies();
    for (const [key, value] of referenceStoreEntries(clock - 40 * 60_000)) mockStore.set(key, value);
    const { app } = loadApp();
    const { data } = (await request(app).get('/perps/overview')).body;
    for (const name of ['largest', 'dexes']) {
      expect(data[name]).toMatchObject({ status: 'stale', reasons: ['CAPS_STALE'], readAt: RECORDED_AT - 40 * 60_000 });
    }
    // The categories copy is 41 minutes old and good for three hours.
    expect(data.categories).toMatchObject({ status: 'ok', readAt: RECORDED_AT - 41 * 60_000 });
  });

  it('serves every other block, and says why the order cost and the TWAP figures are missing, before the scheduler has computed them', async () => {
    keepCopies({ native: true, hip3: true, series: true, reference: true });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/overview');
    expect(res.status).toBe(200);
    expect(perpsOverviewSchema.safeParse(res.body.data).error).toBeUndefined();
    const { data } = res.body;
    expect(data.orderCost).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: ['ORDER_COST_NO_COPY'], data: null });
    expect(data.twapFlow).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: ['TWAP_NO_COPY'], data: null });
    expect(data.ribbon).toMatchObject({ status: 'partial', reasons: ['TWAP_NO_COPY'] });
    expect(data.ribbon.data.twap).toBeNull();
    expect(data.moves.status).toBe('ok');
    // A request never computes the views: nothing was asked of any upstream.
    expect(upstream).not.toHaveBeenCalled();
  });

  it('says that the TWAP source was cut at its row cap, with the hours the rows cover, in the order flow and the ribbon cell', async () => {
    keepCopies();
    for (const [key, value] of [twapStoreEntry(clock, 20_000, true)]) mockStore.set(key, value);
    const { app } = loadApp();
    const { data } = (await request(app).get('/perps/overview')).body;
    expect(perpsOverviewSchema.safeParse(data).error).toBeUndefined();
    expect(data.twapFlow).toMatchObject({ status: 'partial', reasons: ['TWAP_ROWS_TRUNCATED'] });
    expect(data.twapFlow.data.coverage).toMatchObject({ complete: false, rowsRead: 6_000, rowCap: 6_000 });
    expect(data.twapFlow.data.coverage.hours).toBeLessThan(10);
    expect(data.ribbon.status).toBe('ok');
    expect(data.ribbon.data.twap).toMatchObject({ complete: false });
  });

  it('marks the order cost stale and the TWAP figures stale when the scheduler fell behind, and serves their last figures', async () => {
    keepCopies();
    for (const [key, value] of [orderCostStoreEntry(clock, 50 * 60_000), twapStoreEntry(clock, 6 * 60_000)]) mockStore.set(key, value);
    const { app } = loadApp();
    const { data } = (await request(app).get('/perps/overview')).body;
    expect(data.orderCost).toMatchObject({ status: 'stale', reasons: ['ORDER_COST_STALE'], readAt: RECORDED_AT - 50 * 60_000 });
    expect(data.orderCost.data.rows).toHaveLength(8);
    expect(data.twapFlow).toMatchObject({ status: 'stale', reasons: ['TWAP_STALE'] });
  });

  it('makes the liquidations unavailable when our database is down, and serves the rest', async () => {
    keepCopies();
    mockGetStats.mockRejectedValue(new Error('connection refused'));
    mockGetChart.mockRejectedValue(new Error('connection refused'));
    const { app } = loadApp();
    const res = await request(app).get('/perps/overview');
    expect(res.status).toBe(200);
    expect(perpsOverviewSchema.safeParse(res.body.data).error).toBeUndefined();
    const { data } = res.body;
    expect(data.liquidations).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: ['LIQUIDATIONS_NO_DATA'], data: null });
    expect(data.ribbon).toMatchObject({ status: 'partial', reasons: ['LIQUIDATIONS_NO_DATA'] });
    expect(data.ribbon.data.liquidations).toBeNull();
    expect(data.moves.status).toBe('ok');

    // The database is left alone for a while, not asked again by every request.
    clock += 2_000;
    await request(app).get('/perps/overview');
    expect(mockGetStats).toHaveBeenCalledTimes(1);
  });

  it('serves the liquidations alone when there is no market copy', async () => {
    keepCopies({});
    const { app } = loadApp();
    const res = await request(app).get('/perps/overview');
    expect(res.status).toBe(200);
    expect(perpsOverviewSchema.safeParse(res.body.data).error).toBeUndefined();
    expect(res.body.data.seq).toBeNull();
    expect(res.body.data.moves.status).toBe('unavailable');
    expect(res.body.data.liquidations.status).toBe('ok');
  });

  it('answers 503 with a machine code only when no block has data', async () => {
    keepCopies({});
    mockGetStats.mockRejectedValue(new Error('down'));
    mockHistory.clear();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/overview');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ success: false, error: 'Perps overview not available yet', code: 'PERPS_OVERVIEW_UNAVAILABLE' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers 503 once, not once per request, while nothing exists, and recovers as soon as a copy appears', async () => {
    keepCopies({});
    mockGetStats.mockRejectedValue(new Error('down'));
    mockHistory.clear();
    const { app } = loadApp();
    await Promise.all([1, 2, 3].map(() => request(app).get('/perps/overview')));
    expect(mockGetStats).toHaveBeenCalledTimes(1);

    keepCopies();
    keepHistory();
    mockGetStats.mockImplementation(async () => statsResult({}, clock - 5_000));
    clock += 20_000;
    expect((await request(app).get('/perps/overview')).status).toBe(200);
  });

  it('gives an ETag, and a 304 with no body to a client that has it, until the next snapshot', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/overview');
    const etag = first.headers.etag;
    expect(etag).toBe(`W/"perps-overview-${first.body.data.seq}.0"`);
    expect(first.headers['cache-control']).toBe('no-cache');

    const again = await request(app).get('/perps/overview?ignored=1').set('If-None-Match', etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');

    clock += 2_000;
    const next = await request(app).get('/perps/overview').set('If-None-Match', etag);
    expect(next.status).toBe(200);
    expect(next.headers.etag).not.toBe(etag);
  });
});

describe('GET /perps/overview, the history', () => {
  it('gives "vs yesterday" from our own series and the revenue block from our own fees samples', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const { body } = await request(app).get('/perps/overview');
    const { ribbon, revenue } = body.data;
    expect(ribbon.data.volumeUsd.vsYesterday).toBeGreaterThan(0);
    expect(ribbon.data.oiUsd.vsYesterday).toBeLessThan(0);
    expect(Math.abs(ribbon.data.volumeUsd.vsYesterdayAt - (RECORDED_AT - 86_400_000))).toBeLessThanOrEqual(60 * 60_000);
    expect(revenue.data.daily).toHaveLength(30);
    expect(revenue.data.coverage).toEqual({ from: '2026-10-22', to: '2026-11-20', days: 30, missing: [] });
    expect(revenue.data.daily.find((d: { day: string }) => d.day === '2026-11-13').hip3).toBeNull();
    expect(revenue.data.daily.find((d: { day: string }) => d.day === '2026-11-20').hip3).toBeGreaterThan(0);
    expect(revenue.data.vsPrev7d).not.toBeNull();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('reads our database once for as many requests as come in, not once per request', async () => {
    keepCopies();
    const { app } = loadApp();
    for (let i = 0; i < 5; i++) {
      await Promise.all(Array.from({ length: 10 }, () => request(app).get('/perps/overview')));
      clock += 2_000;
    }
    // 50 requests over 10 s of snapshots: the three series (the two Overview ones and the fees) are read once.
    expect(mockGetHistory).toHaveBeenCalledTimes(3);
  });

  it('gives null "vs yesterday" in the first 24 hours of the series and an unavailable revenue block with no fees sample, and serves the rest', async () => {
    keepCopies();
    mockHistory.set('perps_ov_volume24h', overviewHistory(clock, 17_000_000_000).filter((row) => row.time > clock - 6 * 3_600_000));
    mockHistory.delete('perps_ov_oi');
    mockHistory.delete('total_fees_24h');
    const { app } = loadApp();
    const res = await request(app).get('/perps/overview');
    expect(res.status).toBe(200);
    expect(perpsOverviewSchema.safeParse(res.body.data).error).toBeUndefined();
    expect(res.body.data.ribbon).toMatchObject({ status: 'ok' });
    expect(res.body.data.ribbon.data.volumeUsd).toMatchObject({ vsYesterday: null, vsYesterdayAt: null });
    expect(res.body.data.ribbon.data.oiUsd).toMatchObject({ vsYesterday: null, vsYesterdayAt: null });
    expect(res.body.data.revenue).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: ['REVENUE_NO_DATA'], data: null });
    expect(res.body.data.moves.status).toBe('ok');
  });

  it('shows "vs yesterday" as null, not a drop, when the HIP-3 copy is missing', async () => {
    keepCopies({ native: true });
    const { app } = loadApp();
    const res = await request(app).get('/perps/overview');
    expect(res.body.data.ribbon.data.volumeUsd).toMatchObject({ total: null, vsYesterday: null });
    expect(res.body.data.revenue.status).toBe('ok');
  });
});

describe('GET /perps/series', () => {
  it('serves the hourly lines, the recorded answer, from the Redis copy only', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/series');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.success).toBe(true);
    expect(perpsSeriesSchema.safeParse(res.body.data).error).toBeUndefined();
    const { data } = res.body;
    expect(data.step).toBe(3_600_000);
    expect(Object.keys(data.price).length).toBeGreaterThan(15);
    expect(Object.keys(data.funding).length).toBeGreaterThan(0);
    expect(data.readAt.price).toBe(Math.floor(RECORDED_AT / 3_600_000) * 3_600_000 + 60_000);
    expect(upstream).not.toHaveBeenCalled();

    if (process.env.UPDATE_PERPS_FIXTURES === '1') writeFileSync(SERIES_FIXTURE, JSON.stringify(res.body));
    expect(res.body).toEqual(JSON.parse(readFileSync(SERIES_FIXTURE, 'utf8')));
  });

  it('keeps a gap as null, leaves out a market with fewer than 24 figures, and does not pad a young market', async () => {
    keepCopies();
    const { special } = seriesCopies(clock);
    const { app } = loadApp();
    const { data } = (await request(app).get('/perps/series')).body;
    expect(data.price[special.gap].c).toHaveLength(168);
    expect(data.price[special.gap].c.slice(39, 43).map((v: number | null) => v === null)).toEqual([false, true, true, false]);
    expect(data.price[special.young].c).toHaveLength(30);
    expect(data.price[special.young].t0).toBe(Math.floor(RECORDED_AT / 3_600_000) * 3_600_000 - 30 * 3_600_000);
    expect(data.price[special.tooShort]).toBeUndefined();
  });

  it('sends a public 5 minute cache header and an ETag, and answers 304 to a client that has it', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/series');
    expect(first.headers['cache-control']).toBe('public, max-age=300');
    expect(first.headers.etag).toMatch(/^W\/"perps-series-[0-9a-f]{16}"$/);
    const again = await request(app).get('/perps/series').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    expect(again.headers['cache-control']).toBe('public, max-age=300');
  });

  it('reads Redis at most once a minute however many requests come, and nothing but the two series keys', async () => {
    keepCopies();
    const reads: string[][] = [];
    const { app } = loadApp();
    const fresh = require('../../../src/core/redis.service').redisService as { mget: (keys: string[]) => Promise<unknown> };
    const original = fresh.mget;
    fresh.mget = async (keys: string[]) => (reads.push(keys), original(keys));
    await Promise.all([1, 2, 3, 4].map(() => request(app).get('/perps/series')));
    const seriesReads = reads.filter((keys) => keys.some((key) => key.startsWith('perps:series:')));
    expect(seriesReads).toHaveLength(1);
    expect(seriesReads[0]).toEqual(['perps:series:price:v1', 'perps:series:funding:v1']);
    fresh.mget = original;
  });

  it('answers 503 with a machine code when the loops have written nothing yet', async () => {
    keepCopies({ native: true, hip3: true });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/series');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ success: false, error: 'Perps series not available yet', code: 'PERPS_SERIES_UNAVAILABLE' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('serves nothing from a copy that is not what the loops write, and from lines read more than 3 hours ago', async () => {
    keepCopies({ native: true, hip3: true });
    mockStore.set('perps:series:price:v1', '{"nope":true}');
    mockStore.set('perps:series:funding:v1', 'not json');
    expect((await request(loadApp().app).get('/perps/series')).status).toBe(503);

    keepCopies();
    clock += 3 * 3_600_000 + 5 * 60_000;
    mockStore.set('perp:raw_data:updated_at', String(clock - 1_500));
    expect((await request(loadApp().app).get('/perps/series')).status).toBe(503);
  });

  it('takes no parameter: an unknown one changes nothing', async () => {
    keepCopies();
    const { app } = loadApp();
    const plain = await request(app).get('/perps/series');
    const withParam = await request(app).get('/perps/series?dex=xyz');
    expect(withParam.status).toBe(200);
    expect(withParam.headers.etag).toBe(plain.headers.etag);
  });
});

describe('chg7d in the markets and the Overview', () => {
  it('is filled for the markets that have a 7 day line, null for the rest and for a line under 6 days', async () => {
    keepCopies();
    const { special } = seriesCopies(clock);
    const { app } = loadApp();
    const rows = (await request(app).get('/perps/markets')).body.data.rows as Array<{ id: string; chg7d: number | null; markPx: number | null }>;
    const filled = rows.filter((row) => row.chg7d !== null);
    expect(filled.length).toBeGreaterThan(15);
    expect(filled.length).toBeLessThan(rows.length);
    expect(rows.find((row) => row.id === special.young)?.chg7d).toBeNull();
    expect(rows.find((row) => row.id === special.tooShort)?.chg7d).toBeNull();
    const withLine = seriesCopies(clock).price.series;
    for (const row of filled) expect(row.chg7d).toBeCloseTo((row.markPx as number) / withLine[row.id].open - 1, 10);
  });

  it('shows in the ranked lists of the Overview', async () => {
    keepCopies();
    const { app } = loadApp();
    const { data } = (await request(app).get('/perps/overview')).body;
    expect(data.largest.data.byVolume.rows.some((row: { chg7d: number | null }) => row.chg7d !== null)).toBe(true);
  });

  it('is null on every row when the loops have written nothing', async () => {
    keepCopies({ native: true, hip3: true });
    const { app } = loadApp();
    const rows = (await request(app).get('/perps/markets')).body.data.rows as Array<{ chg7d: number | null }>;
    expect(rows.every((row) => row.chg7d === null)).toBe(true);
  });
});
