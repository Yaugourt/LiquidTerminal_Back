/**
 * GET /perps/oi and GET /perps/oi/history through the real route and services. The only fakes: Redis (the
 * copies the loops and the scheduler keep) and the repository (our database). `/perps/oi` must never query the
 * database nor call an upstream. `/perps/oi/history` may read the table, but only for a market of the list or one
 * of three perimeters, once per TTL and window, and never calls an upstream.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { historyFillStatusKey } from '../../../src/constants/perps.history-fill';
import { fillStatus } from '../../fixtures/perps/history-fill-inputs';
import { OI_SAMPLES_VIEW_KEY, oiHistoryMarketKey, oiHistoryScopeKey } from '../../../src/constants/perps.oi';
import { perpsOiHistorySchema, perpsOiSchema } from '../../../src/contracts/perps/oi';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { HOUR_MS, OI_AT, TO_HOUR, fullSnapshot, groupHoursOf, marketHoursOf, samplesBy, syntheticTable, type TableRow } from '../../fixtures/perps/oi-inputs';
import { viewStoreEntry } from '../../fixtures/perps/order-cost-inputs';
import { referenceStoreEntries } from '../../fixtures/perps/reference-inputs';
import { limitsStoreEntry } from '../../fixtures/perps/dex-limits';
import { PERPS_LIMITS_STALE_AFTER_MS } from '../../../src/constants/perps.cache';

// Built inside the factory: the fixtures below load services that read this module before a top-level `const` exists.
jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

const mockStore = new Map<string, string>();
const mockSets: string[] = [];
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string) => {
      mockSets.push(key);
      mockStore.set(key, value);
    },
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    isHealthy: () => true,
    getClient: () => ({ get: async (key: string) => mockStore.get(key) ?? null }),
  },
}));

/** Our database: the changes are read by the scheduler, the history on request (bounded). */
const mockReadSamples = jest.fn();
const mockReadGroup = jest.fn();
const mockReadMarket = jest.fn();
jest.mock('../../../src/repositories/prisma/perp-market-hourly.repository', () => ({
  PerpMarketHourlyRepository: class {
    readOiSamples = mockReadSamples;
    readGroupHours = mockReadGroup;
    readMarketHours = mockReadMarket;
  },
}));
// The rest of the perps routes' imports reach services that are not under test here.
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({ HistoricalStatsService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({ HistoricalChartService: { getInstance: () => ({}) } }));

let clock = OI_AT + 5_000;
const COPY_AT = OI_AT - 30_000;
let table: TableRow[] = [];

type History = 'full' | 'empty' | 'none' | 'young' | 'garbage';

async function keepCopies(o: { markets?: boolean; history?: History; categories?: boolean; limits?: number | null } = {}): Promise<void> {
  const { markets = true, history = 'full', categories = true, limits = null } = o;
  mockStore.clear();
  mockSets.length = 0;
  if (markets) {
    mockStore.set('perp:raw_data', JSON.stringify(FULL_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 6_500));
    mockStore.set('hip3:universe', JSON.stringify({ ...FULL_HIP3, readAt: clock - 45_000, liveAt: clock - 17_000, comparison: null }));
    if (categories) for (const [key, value] of referenceStoreEntries(clock - 60_000)) mockStore.set(key, value);
    if (limits !== null) {
      const [key, value] = limitsStoreEntry(limits);
      mockStore.set(key, value);
    }
  }
  if (history === 'none') return;
  const snapshot = await fullSnapshot();
  const at = (offset: number) => (offset === -1 ? 1 : offset === -24 ? 1 / 1.1 : 1 / 2);
  const rows = snapshot.perps.rows.map((row) => ({
    market: row.id,
    dex: row.dex ?? '',
    at: history === 'young' ? { [-1]: row.oiUsd } : { [-1]: (row.oiUsd ?? 0) * at(-1), [-24]: (row.oiUsd ?? 0) * at(-24), [-168]: (row.oiUsd ?? 0) * at(-168) },
  }));
  const samples = history === 'empty' ? { ...samplesBy([], TO_HOUR, COPY_AT) } : history === 'garbage' ? { markets: 'nope' } : samplesBy(rows, TO_HOUR, COPY_AT);
  const [key, value] = viewStoreEntry(OI_SAMPLES_VIEW_KEY, COPY_AT, samples);
  mockStore.set(key, value);
}

function loadApp(): { app: express.Express; upstream: jest.Mock } {
  jest.resetModules();
  const upstream = jest.fn(() => {
    throw new Error('an upstream was called from a request');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream);
  jest.spyOn(BaseApiService.prototype, 'get').mockImplementation(upstream);
  const app = express();
  app.use('/perps', (require('../../../src/routes/perps/perps.routes') as typeof import('../../../src/routes/perps/perps.routes')).default);
  return { app, upstream };
}

beforeAll(async () => {
  table = syntheticTable(await fullSnapshot(), { days: 8 });
});

beforeEach(() => {
  clock = OI_AT + 5_000;
  delete process.env.PERPS_OI_ENABLED;
  // The fill's own state is tested at the end; the other tests read the answers of a table whose fill is off.
  process.env.PERPS_OI_FILL_ENABLED = 'false';
  mockReadSamples.mockReset().mockImplementation(async () => {
    throw new Error('the database was queried from GET /perps/oi');
  });
  mockReadGroup.mockReset().mockImplementation(async (from: number, to: number) => groupHoursOf(table, from, to));
  mockReadMarket.mockReset().mockImplementation(async (id: string, from: number, to: number) => marketHoursOf(table, id, from, to));
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /perps/oi', () => {
  it('serves the blocks as the contract says, with no query and no upstream, and sets the cache headers', async () => {
    await keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/oi');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = perpsOiSchema.parse(res.body.data);
    expect(data.updatedAt).toBe(clock);
    for (const key of ['ribbon', 'byDex', 'byCategory', 'concentration', 'movers', 'atCap', 'markets'] as const) expect([key, data[key].status]).toEqual([key, 'ok']);
    expect(data.limits).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.OI_LIMITS_NOT_READ] });
    expect(data.ribbon.data!.all.markets).toBe(354);
    expect(data.ribbon.data!.all.change24h.markets).toBeGreaterThan(300);
    expect(data.ribbon.data!.all.change24h.value).toBeCloseTo(0.1, 9);
    expect(data.markets.data!.rows.find((row) => row.id === 'BTC')).toMatchObject({ chg7d: expect.closeTo(1, 9) });
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"perps-oi-\d+\.0-\d+"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockReadSamples).not.toHaveBeenCalled();
    expect(mockReadGroup).not.toHaveBeenCalled();
    expect(mockReadMarket).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('fills the limits block from the limits copy, with no query and no upstream, and the other blocks are as without it', async () => {
    await keepCopies();
    const without = perpsOiSchema.parse((await request(loadApp().app).get('/perps/oi')).body.data);
    await keepCopies({ limits: clock - 120_000 });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/oi');
    const data = perpsOiSchema.parse(res.body.data);
    expect(data.limits).toMatchObject({ status: 'ok', reasons: [], readAt: clock - 120_000 });
    expect(data.limits.data!.rows.map((row) => row.dex).sort()).toEqual(['io', 'mkts', 'para', 'xyz']);
    const xyz = data.limits.data!.rows.find((row) => row.dex === 'xyz')!;
    expect(xyz.totalOiCapUsd).toBe(10_000_000_000);
    expect(xyz.oiUsd).toBe(data.byDex.data!.rows.find((row) => row.dex === 'xyz')!.oiUsd);
    expect(xyz.usedPct).toBeCloseTo(((xyz.oiUsd as number) / 10_000_000_000) * 100, 9);
    for (const key of ['ribbon', 'byDex', 'byCategory', 'concentration', 'movers', 'atCap', 'markets'] as const) expect(data[key]).toEqual(without[key]);
    expect(res.headers.etag).toMatch(/^W\/"perps-oi-\d+\.0-\d+-l\d+"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockReadSamples).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('says the limits are stale when the copy is old, with the reason and the old rows, and keeps another ETag than the fresh one', async () => {
    await keepCopies({ limits: clock - 60_000 });
    const fresh = await request(loadApp().app).get('/perps/oi');
    await keepCopies({ limits: clock - PERPS_LIMITS_STALE_AFTER_MS - 1 });
    const res = await request(loadApp().app).get('/perps/oi');
    const data = perpsOiSchema.parse(res.body.data);
    expect(data.limits).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.OI_LIMITS_STALE] });
    expect(data.limits.data!.rows).toHaveLength(4);
    expect(res.headers.etag).toMatch(/-stale"$/);
    expect(res.headers.etag).not.toBe(fresh.headers.etag);
  });

  it('keeps the limits unavailable, and the answer 200, when Redis cannot be read for the copies', async () => {
    await keepCopies({ limits: clock - 60_000 });
    const { app } = loadApp();
    const redis = (require('../../../src/core/redis.service') as { redisService: { mget: unknown } }).redisService;
    const mget = redis.mget;
    redis.mget = async () => {
      throw new Error('redis down');
    };
    const res = await request(app).get('/perps/oi');
    redis.mget = mget;
    expect(res.status).toBe(200);
    expect(perpsOiSchema.parse(res.body.data).limits).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.OI_LIMITS_NOT_READ] });
  });

  it('carries the same seq as /perps/markets, since both are built from the one snapshot', async () => {
    await keepCopies();
    const { app } = loadApp();
    const markets = await request(app).get('/perps/markets');
    const oi = await request(app).get('/perps/oi');
    expect(oi.body.data.seq).toBe(markets.body.data.seq);
  });

  it('has the totals of the market snapshot the Overview reads, to the dollar', async () => {
    await keepCopies();
    const { app } = loadApp();
    const oi = await request(app).get('/perps/oi');
    expect(oi.body.data.ribbon.data.all.oiUsd).toBe((await fullSnapshot()).perps.totals.oiUsd.total);
  });

  it('answers 304 with no body to a client that already has the ETag, and 200 once the snapshot has moved on', async () => {
    await keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/oi');
    clock += 100;
    const again = await request(app).get('/perps/oi').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    clock += 3_000;
    const later = await request(app).get('/perps/oi').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
  });

  it('answers the live blocks and says the samples have no copy until the scheduler has computed them', async () => {
    await keepCopies({ history: 'none' });
    const { app } = loadApp();
    const res = await request(app).get('/perps/oi');
    expect(res.status).toBe(200);
    const data = perpsOiSchema.parse(res.body.data);
    expect(data.concentration.status).toBe('ok');
    expect(data.ribbon).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.OI_SAMPLES_NO_COPY] });
    expect(data.ribbon.data!.all.oiUsd).not.toBeNull();
    expect(data.movers).toMatchObject({ status: 'unavailable', data: null });
    expect(data.markets.data!.rows.every((row) => row.chg24h === null)).toBe(true);
  });

  it('says the table is warming when it is empty: nulls and unavailable blocks, never zeros', async () => {
    await keepCopies({ history: 'empty' });
    const { app } = loadApp();
    const data = perpsOiSchema.parse((await request(app).get('/perps/oi')).body.data);
    expect(data.ribbon).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.OI_SAMPLES_WARMING] });
    expect(data.ribbon.data!.all.change24h).toEqual({ value: null, markets: 0 });
    expect(data.movers).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.OI_SAMPLES_WARMING] });
    expect(data.byDex.status).toBe('ok');
  });

  it('has the 1 h change and nothing else while the table is a few hours old', async () => {
    await keepCopies({ history: 'young' });
    const { app } = loadApp();
    const data = perpsOiSchema.parse((await request(app).get('/perps/oi')).body.data);
    expect(data.windows['24h'].fromHourMs).toBeNull();
    expect(data.windows['1h'].fromHourMs).toBe(TO_HOUR - HOUR_MS);
    expect(data.ribbon.reasons).toEqual([PERPS_REASON.OI_SAMPLES_WARMING]);
    expect(data.markets.data!.rows[0].chg1h).toBeCloseTo(0, 12);
    expect(data.markets.data!.rows[0].chg24h).toBeNull();
  });

  it('treats stored samples that do not match their shape as no copy', async () => {
    await keepCopies({ history: 'garbage' });
    const { app } = loadApp();
    const res = await request(app).get('/perps/oi');
    expect(res.status).toBe(200);
    expect(res.body.data.ribbon.reasons).toEqual([PERPS_REASON.OI_SAMPLES_NO_COPY]);
  });

  it('says samples older than two of their periods are stale', async () => {
    clock = COPY_AT + 11 * 60_000;
    await keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/perps/oi');
    expect(res.body.data.ribbon.status).toBe('stale');
    expect(res.headers.etag).toMatch(/-stale"$/);
  });

  it('has the by-category block unavailable without the categories copy, and the cap blocks follow the caps copy', async () => {
    await keepCopies({ categories: false });
    const { app } = loadApp();
    const data = perpsOiSchema.parse((await request(app).get('/perps/oi')).body.data);
    expect(data.byCategory).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.CATEGORIES_NO_COPY] });
    expect(data.atCap).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.CAPS_NO_COPY] });
  });

  it('answers 503 with Retry-After before the first market snapshot, even with samples', async () => {
    await keepCopies({ markets: false });
    const { app } = loadApp();
    const res = await request(app).get('/perps/oi');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'PERPS_OI_UNAVAILABLE' });
    expect(mockReadSamples).not.toHaveBeenCalled();
  });

  it('answers 503 when the page is switched off', async () => {
    await keepCopies();
    process.env.PERPS_OI_ENABLED = 'false';
    const { app } = loadApp();
    expect((await request(app).get('/perps/oi')).status).toBe(503);
  });
});

describe('GET /perps/oi/history', () => {
  it('serves a perimeter from one bounded read, as parallel arrays with their gaps and coverage, and sets the cache headers', async () => {
    await keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/oi/history?scope=native&hours=168');
    expect(res.status).toBe(200);
    const data = perpsOiHistorySchema.parse(res.body.data);
    expect(data).toMatchObject({ scope: 'native', market: null, hours: 168 });
    expect(data.series).toMatchObject({ status: 'ok', source: ['liquidterminal'] });
    const series = data.series.data!;
    expect([series.times.length, series.oiUsd.length, series.volumeUsd.length, series.markets!.length]).toEqual([168, 168, 168, 168]);
    expect(series.times[167]).toBe(TO_HOUR - HOUR_MS);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"perps-oi-history-scope-native-168-\d+"$/);
    expect(mockReadGroup).toHaveBeenCalledTimes(1);
    expect(mockReadSamples).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
    expect(mockSets.sort()).toEqual((['all', 'hip3', 'native'] as const).map((scope) => oiHistoryScopeKey(scope, 168)).sort());
  });

  it('defaults to all markets over a week, and serves one market, in any case, from its own rows', async () => {
    await keepCopies();
    const { app } = loadApp();
    const all = await request(app).get('/perps/oi/history');
    expect(all.body.data).toMatchObject({ scope: 'all', hours: 168 });
    const market = await request(app).get('/perps/oi/history?market=XYZ:soxl&hours=24');
    expect(market.status).toBe(200);
    expect(market.body.data).toMatchObject({ scope: null, market: 'xyz:SOXL', hours: 24 });
    expect(market.body.data.series.data.oiUnits).toHaveLength(24);
    expect(mockReadMarket.mock.calls[0][0]).toBe('xyz:SOXL');
    expect(mockSets).toContain(oiHistoryMarketKey('xyz:SOXL', 24));
  });

  it('starts one read per series and TTL, however many requests come in: the others are served from the copy', async () => {
    await keepCopies();
    const { app } = loadApp();
    for (let i = 0; i < 6; i++) {
      await request(app).get('/perps/oi/history?scope=all&hours=720');
      await request(app).get('/perps/oi/history?scope=hip3&hours=720');
      await request(app).get('/perps/oi/history?market=BTC&hours=720');
    }
    expect(mockReadGroup).toHaveBeenCalledTimes(1);
    expect(mockReadMarket).toHaveBeenCalledTimes(1);
  });

  it('answers 304 to a client that has the ETag', async () => {
    await keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/oi/history?scope=all&hours=24');
    const again = await request(app).get('/perps/oi/history?scope=all&hours=24').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
  });

  it('is partial, with where the table starts, when it is younger than the window, and has every hour of the window', async () => {
    await keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/perps/oi/history?scope=all&hours=2160');
    const data = perpsOiHistorySchema.parse(res.body.data);
    expect(data.series.status).toBe('partial');
    expect(data.series.reasons).toContain(PERPS_REASON.OI_HISTORY_WARMING);
    expect(data.series.data!.times).toHaveLength(2160);
    expect(data.series.data!.coverage.firstHourMs).toBe(TO_HOUR - (8 * 24 - 1) * HOUR_MS);
  });

  it('says warming, with no data, for an empty table', async () => {
    await keepCopies();
    mockReadGroup.mockResolvedValue([]);
    const { app } = loadApp();
    const res = await request(app).get('/perps/oi/history?scope=hip3&hours=24');
    expect(res.status).toBe(200);
    expect(res.body.data.series).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.OI_HISTORY_WARMING] });
  });

  it.each([
    ['an unknown scope', 'scope=spot'],
    ['an unknown window', 'hours=100'],
    ['a window that is not a number', 'hours=week'],
    ['a window given twice', 'hours=24&hours=168'],
    ['a scope and a market together', 'scope=all&market=BTC'],
    ['a market that is not a market id', 'market=BTC%20OR%201%3D1'],
    ['an empty market', 'market='],
    ['a negative window', 'hours=-24'],
  ])('answers 400 for %s, before any read', async (_name, query) => {
    await keepCopies();
    const { app } = loadApp();
    const res = await request(app).get(`/perps/oi/history?${query}`);
    expect(res.status).toBe(400);
    expect(mockReadGroup).not.toHaveBeenCalled();
    expect(mockReadMarket).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('answers 404 for a market that is not in the list, before any key or read exists', async () => {
    await keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/perps/oi/history?market=NOTAMARKET');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, code: 'PERPS_MARKET_UNKNOWN' });
    expect(mockReadMarket).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('answers 503 with Retry-After before the first market snapshot for a market, and when the page is switched off', async () => {
    await keepCopies({ markets: false });
    const { app } = loadApp();
    const res = await request(app).get('/perps/oi/history?market=BTC');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('PERPS_OI_HISTORY_UNAVAILABLE');
    process.env.PERPS_OI_ENABLED = 'false';
    expect((await request(app).get('/perps/oi/history?scope=all')).status).toBe(503);
  });

  it('answers 503 when the read fails and no copy is kept', async () => {
    await keepCopies();
    mockReadGroup.mockRejectedValue(new Error('canceling statement due to statement timeout'));
    const { app } = loadApp();
    const res = await request(app).get('/perps/oi/history?scope=all&hours=8760');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('2');
  });
});

describe('the status of the start-up fill in GET /perps/oi and GET /perps/oi/history', () => {
  it('says off when the fill is switched off, waiting when it is on and has not reported, and what the job stored while it works', async () => {
    await keepCopies();
    const off = await request(loadApp().app).get('/perps/oi');
    expect(perpsOiSchema.parse(off.body.data).historyFill).toMatchObject({ kind: 'oi', state: 'off', marketsDone: 0, marketsTotal: 0, depthDays: 8 });

    process.env.PERPS_OI_FILL_ENABLED = 'true';
    const waiting = await request(loadApp().app).get('/perps/oi');
    expect(perpsOiSchema.parse(waiting.body.data).historyFill).toMatchObject({ state: 'waiting', marketsDone: 0 });
    expect(waiting.headers.etag).toMatch(/-fill-waiting-0\.0\.0"$/);

    mockStore.set(historyFillStatusKey('oi'), JSON.stringify(fillStatus('oi')));
    const { app } = loadApp();
    const running = await request(app).get('/perps/oi');
    expect(perpsOiSchema.parse(running.body.data).historyFill).toEqual(fillStatus('oi'));
    expect(running.headers.etag).toMatch(/-fill-running-212\.371\.0"$/);

    const history = await request(app).get('/perps/oi/history?scope=all&hours=24');
    expect(history.status).toBe(200);
    expect(perpsOiHistorySchema.parse(history.body.data).historyFill).toEqual(fillStatus('oi'));
    expect(history.headers.etag).toMatch(/-fill-running-212\.371\.0"$/);
    mockStore.delete(historyFillStatusKey('oi'));
  });
});

