/**
 * GET /perps/liquidity, GET /perps/liquidity/market and GET /perps/liquidity/history through the real routes and services. The only fakes:
 * Redis (the rows the books loop keeps, the scheduler's copies), the repository (our database) and the base client
 * (no request may call an upstream, so any call fails the test). `/perps/liquidity` must never query the database.
 * `/perps/liquidity/history` reads the table only for a market of the list, once per TTL and window.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { PERPS_ORDER_COST_VIEW_KEY } from '../../../src/constants/perps.cache';
import { LIQUIDITY_TIER_A_SIZE, PERPS_LIQUIDITY_COST_VIEW_KEY, liquidityHistoryKey, liquidityRowKey } from '../../../src/constants/perps.liquidity';
import { perpsLiquidityHistorySchema, perpsLiquidityMarketSchema, perpsLiquiditySchema } from '../../../src/contracts/perps/liquidity';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { HOUR_MS, OI_AT, fullSnapshot } from '../../fixtures/perps/oi-inputs';
import { orderCostCopy, viewStoreEntry } from '../../fixtures/perps/order-cost-inputs';
import { referenceStoreEntries } from '../../fixtures/perps/reference-inputs';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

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

const mockReadHours = jest.fn();
jest.mock('../../../src/repositories/prisma/perp-liquidity-hourly.repository', () => ({
  PerpLiquidityHourlyRepository: class {
    readHours = mockReadHours;
    upsertBooks = jest.fn();
    upsertSlips = jest.fn();
    deleteOlderThan = jest.fn();
  },
}));
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({ HistoricalStatsService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({ HistoricalChartService: { getInstance: () => ({}) } }));

let clock = OI_AT + 5_000;
const ROWS_AT = OI_AT - 60_000;
const hourOf = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;

interface Keep {
  markets?: boolean;
  rows?: 'tierA' | 'all' | 'none' | 'old';
  baseCost?: boolean;
  extendedCost?: boolean;
}

async function keepCopies(o: Keep = {}): Promise<{ tier: string[] }> {
  const { markets = true, rows = 'tierA', baseCost = true, extendedCost = false } = o;
  mockStore.clear();
  mockSets.length = 0;
  const { tierAIds } = await import('../../../src/services/perps/perps.liquidity');
  const { marketLiquidity } = await import('../../../src/services/perps/perps.liquidity-books');
  const snapshot = await fullSnapshot();
  const tier = tierAIds(snapshot.perps.rows);
  if (markets) {
    mockStore.set('perp:raw_data', JSON.stringify(FULL_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 6_500));
    mockStore.set('hip3:universe', JSON.stringify({ ...FULL_HIP3, readAt: clock - 45_000, liveAt: clock - 17_000, comparison: null }));
    for (const [key, value] of referenceStoreEntries(clock - 60_000)) mockStore.set(key, value);
  }
  const wanted = rows === 'all' ? snapshot.perps.rows.map((row) => row.id) : rows === 'none' ? [] : tier;
  wanted.forEach((id, index) => {
    const readAt = rows === 'old' ? clock - 20 * 60_000 : ROWS_AT;
    // Each market has its own mid and depth so the sorts have something to order.
    const scale = 1 + (index % 7);
    const books = { default: { time: readAt, bids: [{ px: 100 - 0.01 * scale, sz: 10 * scale }, { px: 99, sz: 100 }], asks: [{ px: 100 + 0.01 * scale, sz: 8 * scale }, { px: 101, sz: 100 }] } };
    mockStore.set(liquidityRowKey(id), JSON.stringify(marketLiquidity({ id, tier: index < LIQUIDITY_TIER_A_SIZE ? 'A' : 'rest', books, calls: 1, readAt })));
  });
  if (baseCost) {
    const [key, value] = viewStoreEntry(PERPS_ORDER_COST_VIEW_KEY, clock - 60_000, orderCostCopy(clock));
    mockStore.set(key, value);
  }
  if (extendedCost) {
    const base = orderCostCopy(clock);
    const extra = tier.slice(8, 12);
    const copy = { wanted: extra, rows: extra.map((id, i) => ({ ...base.rows[i % base.rows.length], id, dex: id.includes(':') ? id.slice(0, id.indexOf(':')) : null, readAt: clock - 90_000 })) };
    const [key, value] = viewStoreEntry(PERPS_LIQUIDITY_COST_VIEW_KEY, clock - 90_000, copy);
    mockStore.set(key, value);
  }
  return { tier };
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

/** The table's rows for one market: `hours` hours back from the last closed one, with a hole or two. */
function tableRows(hours: number, holes: number[] = []) {
  const last = hourOf(clock) - HOUR_MS;
  return Array.from({ length: hours }, (_, i) => last - (hours - 1 - i) * HOUR_MS)
    .filter((_, i) => !holes.includes(i))
    .map((hourMs) => ({ hourMs, midPx: 100, spreadBp: 1.5, bid10Usd: 10, ask10Usd: 11, bid50Usd: 50, ask50Usd: 51, bid100Usd: 100, ask100Usd: 101, slip10kBp: null, slip100kBp: 2, slip1mBp: null }));
}

beforeEach(() => {
  clock = OI_AT + 5_000;
  for (const key of ['PERPS_LIQUIDITY_ENABLED', 'PERPS_LIQUIDITY_ALL_MARKETS_ENABLED', 'PERPS_LIQUIDITY_COST_EXTENDED_ENABLED', 'PERPS_ORDER_COST_ENABLED']) delete process.env[key];
  mockReadHours.mockReset().mockImplementation(async () => tableRows(24));
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /perps/liquidity', () => {
  it('serves the three blocks as the contract says, with no query and no upstream, and sets the cache headers', async () => {
    await keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/liquidity');
    expect(res.status).toBe(200);
    const data = perpsLiquiditySchema.parse(res.body.data);
    expect(data).toMatchObject({ scope: 'top', sort: 'depth50' });
    expect(data.rows).toMatchObject({ status: 'ok', source: ['hyperliquid'] });
    expect(data.rows.data?.rows).toHaveLength(LIQUIDITY_TIER_A_SIZE);
    expect(data.groups.data?.total.markets).toBe(LIQUIDITY_TIER_A_SIZE);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"perps-liquidity-top-depth50-/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockReadHours).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('carries the same seq as /perps/markets, since both are built from the one snapshot', async () => {
    await keepCopies();
    const { app } = loadApp();
    const markets = await request(app).get('/perps/markets');
    const liquidity = await request(app).get('/perps/liquidity');
    expect(liquidity.body.data.seq).toBe(markets.body.data.seq);
  });

  it('sorts by each of the three orders, the first row being the best', async () => {
    await keepCopies({ extendedCost: false });
    const { app } = loadApp();
    const depth = (await request(app).get('/perps/liquidity?sort=depth50')).body.data.rows.data.rows;
    const totals = depth.filter((row: { rank: number | null }) => row.rank !== null).map((row: { bands: Record<string, { totalUsd: number }> }) => row.bands['50'].totalUsd);
    expect([...totals].sort((a: number, b: number) => b - a)).toEqual(totals);
    const spread = (await request(app).get('/perps/liquidity?sort=spread')).body.data.rows.data.rows.map((row: { spreadBp: number }) => row.spreadBp);
    expect([...spread].sort((a: number, b: number) => a - b)).toEqual(spread);
    const cost = (await request(app).get('/perps/liquidity?sort=cost100k')).body.data;
    const ranked = cost.rows.data.rows.filter((row: { rank: number | null }) => row.rank !== null);
    expect(ranked).toHaveLength(8);
    const byId = new Map(cost.cost.data.rows.map((row: { id: string; costBps: { usd100k: number } | null }) => [row.id, row.costBps?.usd100k]));
    const values = ranked.map((row: { id: string }) => byId.get(row.id) as number);
    expect([...values].sort((a: number, b: number) => a - b)).toEqual(values);
  });

  it('refuses a scope or a sort it does not know with a 400, before any work', async () => {
    await keepCopies();
    const { app } = loadApp();
    expect((await request(app).get('/perps/liquidity?sort=volume')).status).toBe(400);
    expect((await request(app).get('/perps/liquidity?scope=everything')).status).toBe(400);
  });

  it('says why a market has no cost: the paid read is off, as a reason on the row, with the eight priced', async () => {
    await keepCopies();
    const { app } = loadApp();
    const data = perpsLiquiditySchema.parse((await request(app).get('/perps/liquidity')).body.data);
    expect(data.cost.status).toBe('partial');
    expect(data.cost.data?.extended).toBe(false);
    const rows = data.cost.data!.rows;
    expect(rows.filter((row) => row.costBps !== null)).toHaveLength(8);
    const without = rows.filter((row) => row.costBps === null);
    expect(without).toHaveLength(LIQUIDITY_TIER_A_SIZE - 8);
    expect(without.every((row) => row.reason === PERPS_REASON.LIQUIDITY_COST_EXTENDED_OFF && row.measurablePct === null)).toBe(true);
    expect(data.cost.reasons).toContain(PERPS_REASON.LIQUIDITY_COST_EXTENDED_OFF);
  });

  it('takes the extended view rows when, and only when, the paid read is switched on with the word true (case ignored by the repo helper; 1, yes, on stay off)', async () => {
    const { tier } = await keepCopies({ extendedCost: true });
    for (const value of ['1', 'yes', 'on', 'false', '']) {
      process.env.PERPS_LIQUIDITY_COST_EXTENDED_ENABLED = value;
      const { app } = loadApp();
      const data = perpsLiquiditySchema.parse((await request(app).get('/perps/liquidity')).body.data);
      expect([value, data.cost.data?.rows.filter((row) => row.costBps !== null).length]).toEqual([value, 8]);
    }
    process.env.PERPS_LIQUIDITY_COST_EXTENDED_ENABLED = 'true';
    const { app } = loadApp();
    const data = perpsLiquiditySchema.parse((await request(app).get('/perps/liquidity')).body.data);
    expect(data.cost.data?.extended).toBe(true);
    expect(data.cost.data?.rows.filter((row) => row.costBps !== null)).toHaveLength(12);
    const extra = data.cost.data!.rows.find((row) => row.id === tier[8]);
    expect(extra).toMatchObject({ reason: null, source: 'hypedexer' });
    const missing = data.cost.data!.rows.find((row) => row.id === tier[20]);
    expect(missing).toMatchObject({ costBps: null, reason: PERPS_REASON.LIQUIDITY_COST_NOT_READ });
  });

  it('is unavailable before the loop has read anything, with the market list intact', async () => {
    await keepCopies({ rows: 'none' });
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidity');
    expect(res.status).toBe(200);
    expect(res.body.data.rows).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.LIQUIDITY_NO_COPY] });
  });

  it('says every row is stale, at the newest read, when the loop has stopped for a while', async () => {
    await keepCopies({ rows: 'old' });
    const { app } = loadApp();
    const data = perpsLiquiditySchema.parse((await request(app).get('/perps/liquidity')).body.data);
    expect(data.rows).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.LIQUIDITY_STALE], readAt: clock - 20 * 60_000 });
    expect(data.rows.data?.rows.every((row) => row.stale)).toBe(true);
  });

  it('shows every market in scope all, saying the others have no row while the hourly read is off', async () => {
    await keepCopies({ rows: 'tierA' });
    process.env.PERPS_LIQUIDITY_ALL_MARKETS_ENABLED = 'false';
    const { app } = loadApp();
    const data = perpsLiquiditySchema.parse((await request(app).get('/perps/liquidity?scope=all')).body.data);
    expect(data.rows).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.LIQUIDITY_REST_OFF] });
    expect(data.rows.data).toMatchObject({ markets: 354, withRead: LIQUIDITY_TIER_A_SIZE });
  });

  it('serves all 354 markets of scope all when each has a read', async () => {
    await keepCopies({ rows: 'all' });
    const { app } = loadApp();
    const data = perpsLiquiditySchema.parse((await request(app).get('/perps/liquidity?scope=all&sort=spread')).body.data);
    expect(data.rows).toMatchObject({ status: 'ok' });
    expect(data.rows.data?.rows).toHaveLength(354);
    expect(data.groups.data?.byDex.map((group) => group.key)[0]).toBe('native');
  });

  it('answers 304 with no body to a client that already has the ETag, and 200 once the rows have moved on', async () => {
    await keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/liquidity');
    clock += 100;
    const again = await request(app).get('/perps/liquidity').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    clock += 30_000;
    const later = await request(app).get('/perps/liquidity').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
  });

  it('reads the kept rows once for many requests of the same moment', async () => {
    await keepCopies();
    const { app } = loadApp();
    const { redisService } = require('../../../src/core/redis.service') as { redisService: { mget: (keys: string[]) => Promise<unknown> } };
    const mget = jest.spyOn(redisService, 'mget');
    await Promise.all(Array.from({ length: 20 }, () => request(app).get('/perps/liquidity')));
    const calls = mget.mock.calls.filter(([keys]) => keys.some((key: string) => key.startsWith('perps:liquidity:row:')));
    expect(calls.length).toBeLessThanOrEqual(2);
  });

  it('answers 503 with Retry-After before the first market snapshot, and when the page is switched off', async () => {
    await keepCopies({ markets: false });
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidity');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'PERPS_LIQUIDITY_UNAVAILABLE' });
    await keepCopies();
    process.env.PERPS_LIQUIDITY_ENABLED = 'false';
    const off = loadApp();
    expect((await request(off.app).get('/perps/liquidity')).status).toBe(503);
  });
});

describe('GET /perps/liquidity/market', () => {
  it('gives the very row, rank and cost row of the list of all markets, with no query, no upstream and no write', async () => {
    const { tier } = await keepCopies({ rows: 'all' });
    const { app, upstream } = loadApp();
    const list = perpsLiquiditySchema.parse((await request(app).get('/perps/liquidity?scope=all&sort=depth50')).body.data);
    for (const id of [tier[0], tier[10], 'BTC']) {
      const res = await request(app).get(`/perps/liquidity/market?market=${encodeURIComponent(id)}&sort=depth50`);
      expect(res.status).toBe(200);
      const one = perpsLiquidityMarketSchema.parse(res.body.data);
      expect(one).toMatchObject({ market: id, sort: 'depth50', seq: list.seq });
      expect(one.row.data?.row).toEqual(list.rows.data?.rows.find((row) => row.id === id));
      expect(one.row.data).toMatchObject({ markets: 354, withRead: 354 });
      const listed = list.cost.data!.rows.find((row) => row.id === id)!;
      if (listed.costBps !== null) expect(one.cost.data?.row).toEqual(listed);
      else expect(one.cost.reasons).toContain(listed.reason);
    }
    expect(upstream).not.toHaveBeenCalled();
    expect(mockReadHours).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('is a few hundred bytes, not the list, and sets the cache headers and an ETag of its own', async () => {
    await keepCopies({ rows: 'all' });
    const { app } = loadApp();
    const list = await request(app).get('/perps/liquidity?scope=all');
    const one = await request(app).get('/perps/liquidity/market?market=BTC');
    expect(one.text.length).toBeLessThan(5_000);
    expect(one.text.length).toBeLessThan(list.text.length / 50);
    expect(one.headers['cache-control']).toBe('no-cache');
    expect(one.headers.etag).toMatch(/^W\/"perps-liquidity-market-BTC-depth50-/);
  });

  it('takes an id with a colon, written as is or escaped, and any case, and names the market as the list does', async () => {
    await keepCopies({ rows: 'all' });
    const { app } = loadApp();
    const hip3 = (await fullSnapshot()).perps.rows.find((row) => row.dex !== null)!;
    const plain = await request(app).get(`/perps/liquidity/market?market=${hip3.id}`);
    const escaped = await request(app).get(`/perps/liquidity/market?market=${encodeURIComponent(hip3.id)}`);
    const shouted = await request(app).get(`/perps/liquidity/market?market=${encodeURIComponent(hip3.id.toUpperCase())}`);
    for (const res of [plain, escaped, shouted]) {
      expect(res.status).toBe(200);
      expect(res.body.data.market).toBe(hip3.id);
      expect(res.body.data.row.data.row.dex).toBe(hip3.dex);
    }
    expect((await request(app).get('/perps/liquidity/market?market=btc')).body.data.market).toBe('BTC');
  });

  it('answers 404 for a market outside the list, and 400 for a bad form, a missing market or a sort it does not know', async () => {
    await keepCopies({ rows: 'all' });
    const { app } = loadApp();
    const unknown = await request(app).get('/perps/liquidity/market?market=NOSUCHCOIN');
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ success: false, code: 'PERPS_MARKET_UNKNOWN' });
    expect((await request(app).get('/perps/liquidity/market?market=xyz:NOPE')).status).toBe(404);
    expect((await request(app).get('/perps/liquidity/market?market=BT%20C')).status).toBe(400);
    expect((await request(app).get('/perps/liquidity/market')).status).toBe(400);
    expect((await request(app).get('/perps/liquidity/market?market=BTC&sort=volume')).status).toBe(400);
  });

  it('ranks under the sort asked for, which is the list\'s default when none is given', async () => {
    await keepCopies({ rows: 'all' });
    const { app } = loadApp();
    const bySpread = perpsLiquidityMarketSchema.parse((await request(app).get('/perps/liquidity/market?market=BTC&sort=spread')).body.data);
    const list = perpsLiquiditySchema.parse((await request(app).get('/perps/liquidity?scope=all&sort=spread')).body.data);
    expect(bySpread.sort).toBe('spread');
    expect(bySpread.row.data?.row.rank).toBe(list.rows.data?.rows.find((row) => row.id === 'BTC')?.rank);
    expect(perpsLiquidityMarketSchema.parse((await request(app).get('/perps/liquidity/market?market=BTC')).body.data).sort).toBe('depth50');
  });

  it('says a market has no row yet, with the reason, while the other markets are read', async () => {
    const { tier } = await keepCopies({ rows: 'tierA' });
    const { app } = loadApp();
    const outside = (await fullSnapshot()).perps.rows.map((row) => row.id).find((id) => !tier.includes(id))!;
    const one = perpsLiquidityMarketSchema.parse((await request(app).get(`/perps/liquidity/market?market=${encodeURIComponent(outside)}`)).body.data);
    expect(one.row).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.LIQUIDITY_MARKETS_MISSING] });
    process.env.PERPS_LIQUIDITY_ALL_MARKETS_ENABLED = 'false';
    const off = loadApp();
    const switchedOff = perpsLiquidityMarketSchema.parse((await request(off.app).get(`/perps/liquidity/market?market=${encodeURIComponent(outside)}`)).body.data);
    expect(switchedOff.row.reasons).toEqual([PERPS_REASON.LIQUIDITY_REST_OFF]);
  });

  it('says its row is stale, at the read\'s own time, when the loop has stopped for a while', async () => {
    await keepCopies({ rows: 'old' });
    const { app } = loadApp();
    const one = perpsLiquidityMarketSchema.parse((await request(app).get('/perps/liquidity/market?market=BTC')).body.data);
    expect(one.row).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.LIQUIDITY_STALE], readAt: clock - 20 * 60_000 });
    expect(one.row.data?.row.stale).toBe(true);
  });

  it('answers 304 to a client that has the ETag, 200 once the rows have moved on, and builds once for many requests of the same moment', async () => {
    await keepCopies({ rows: 'all' });
    const { app } = loadApp();
    const first = await request(app).get('/perps/liquidity/market?market=BTC');
    clock += 100;
    const again = await request(app).get('/perps/liquidity/market?market=BTC').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    clock += 30_000;
    const later = await request(app).get('/perps/liquidity/market?market=BTC').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
    const { redisService } = require('../../../src/core/redis.service') as { redisService: { mget: (keys: string[]) => Promise<unknown> } };
    const mget = jest.spyOn(redisService, 'mget');
    await Promise.all(Array.from({ length: 20 }, () => request(app).get('/perps/liquidity/market?market=BTC')));
    expect(mget.mock.calls.filter(([keys]) => keys.some((key: string) => key.startsWith('perps:liquidity:row:'))).length).toBeLessThanOrEqual(1);
  });

  it('answers 503 with Retry-After before the first market snapshot, and when the page is switched off', async () => {
    await keepCopies({ markets: false });
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidity/market?market=BTC');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'PERPS_LIQUIDITY_UNAVAILABLE' });
    await keepCopies();
    process.env.PERPS_LIQUIDITY_ENABLED = 'false';
    const off = loadApp();
    expect((await request(off.app).get('/perps/liquidity/market?market=BTC')).status).toBe(503);
  });
});

describe('GET /perps/liquidity/history', () => {
  it('serves one market as parallel arrays with their gaps and coverage, from one bounded read', async () => {
    await keepCopies();
    mockReadHours.mockImplementation(async () => tableRows(24, [5]));
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/liquidity/history?market=BTC&hours=24');
    expect(res.status).toBe(200);
    const data = perpsLiquidityHistorySchema.parse(res.body.data);
    expect(data).toMatchObject({ market: 'BTC', hours: 24 });
    const series = data.series.data!;
    expect([series.times.length, series.bid10Usd.length, series.slip100kBp.length]).toEqual([24, 24, 24]);
    expect(series.times[23]).toBe(hourOf(clock) - HOUR_MS);
    expect(series.midPx[5]).toBeNull();
    expect(series.coverage).toMatchObject({ present: 23, missingHours: 1 });
    expect(data.series.reasons).toEqual([PERPS_REASON.LIQUIDITY_HISTORY_GAPS]);
    expect(res.headers.etag).toMatch(/^W\/"perps-liquidity-history-BTC-24-\d+"$/);
    expect(mockReadHours).toHaveBeenCalledTimes(1);
    expect(mockReadHours.mock.calls[0][3]).toMatchObject({ timeoutMs: 8_000 });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('defaults to 7 days, resolves the market whatever its case, and a HIP-3 market with its DEX', async () => {
    await keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidity/history?market=btc');
    expect(res.body.data).toMatchObject({ market: 'BTC', hours: 168 });
    const hip3 = (await fullSnapshot()).perps.rows.find((row) => row.dex !== null)!;
    const other = await request(app).get(`/perps/liquidity/history?market=${encodeURIComponent(hip3.id)}&hours=24`);
    expect(other.status).toBe(200);
    expect(other.body.data.market).toBe(hip3.id);
  });

  it('reads the table once per TTL and key, then serves the kept copy', async () => {
    await keepCopies();
    const { app } = loadApp();
    await request(app).get('/perps/liquidity/history?market=BTC&hours=24');
    await request(app).get('/perps/liquidity/history?market=BTC&hours=24');
    expect(mockReadHours).toHaveBeenCalledTimes(1);
    expect(mockSets).toContain(liquidityHistoryKey('BTC', 24));
    clock += 6 * 60_000;
    await request(app).get('/perps/liquidity/history?market=BTC&hours=24');
    expect(mockReadHours).toHaveBeenCalledTimes(2);
  });

  it('answers the empty-table shape: every figure null, no gap, warming, never a zero', async () => {
    await keepCopies();
    mockReadHours.mockImplementation(async () => []);
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidity/history?market=ETH&hours=720');
    expect(res.status).toBe(200);
    const data = perpsLiquidityHistorySchema.parse(res.body.data);
    expect(data.series).toMatchObject({ status: 'unavailable', data: null });
    expect(data.series.reasons).toContain(PERPS_REASON.LIQUIDITY_HISTORY_WARMING);
  });

  it('says warming, partial, when the table is younger than the window', async () => {
    await keepCopies();
    mockReadHours.mockImplementation(async () => tableRows(10));
    const { app } = loadApp();
    const data = perpsLiquidityHistorySchema.parse((await request(app).get('/perps/liquidity/history?market=BTC&hours=24')).body.data);
    expect(data.series).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.LIQUIDITY_HISTORY_WARMING] });
    expect(data.series.data?.coverage).toMatchObject({ present: 10, missingHours: 0 });
    expect(data.series.data?.midPx.slice(0, 14).every((value) => value === null)).toBe(true);
  });

  it('answers 404 for a market that is not in the list, with no key made and no query, and 400 for a bad form or window', async () => {
    await keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidity/history?market=NOPE');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('PERPS_MARKET_UNKNOWN');
    expect(mockReadHours).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
    expect((await request(app).get('/perps/liquidity/history?market=BTC&hours=13')).status).toBe(400);
    expect((await request(app).get('/perps/liquidity/history?market=BTC&hours=2160')).status).toBe(400);
    expect((await request(app).get('/perps/liquidity/history')).status).toBe(400);
    expect((await request(app).get('/perps/liquidity/history?market=BT%00C')).status).toBe(400);
  });

  it('serves the last copy, marked stale, when the table cannot be read, and refuses with a 503 when there is none', async () => {
    await keepCopies();
    const { app } = loadApp();
    await request(app).get('/perps/liquidity/history?market=BTC&hours=24');
    mockReadHours.mockImplementation(async () => {
      throw new Error('statement timeout');
    });
    clock += 12 * 60_000;
    const stale = await request(app).get('/perps/liquidity/history?market=BTC&hours=24');
    expect(stale.status).toBe(200);
    expect(stale.body.data.series.status).toBe('stale');
    expect(stale.headers.etag).toMatch(/-stale"$/);
    const none = await request(app).get('/perps/liquidity/history?market=ETH&hours=24');
    expect(none.status).toBe(503);
    expect(none.headers['retry-after']).toBe('2');
    expect(none.body.code).toBe('PERPS_LIQUIDITY_HISTORY_UNAVAILABLE');
  });

  it('answers 503 before the first market snapshot (warming) and when the page is switched off', async () => {
    await keepCopies({ markets: false });
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidity/history?market=BTC');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    await keepCopies();
    process.env.PERPS_LIQUIDITY_ENABLED = 'false';
    const off = loadApp();
    expect((await request(off.app).get('/perps/liquidity/history?market=BTC')).status).toBe(503);
    expect(mockReadHours).not.toHaveBeenCalled();
  });
});
