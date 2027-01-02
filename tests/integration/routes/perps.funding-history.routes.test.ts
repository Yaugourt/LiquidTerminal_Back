/**
 * GET /perps/funding/heat and GET /perps/funding/history through the real route and services. The only fakes:
 * Redis (the copies the scheduler and the history keep) and the repository (our database). The heat route must
 * never query the database nor call an upstream; the history route may read the table, but only for a market of
 * the list, once per TTL and window, and never calls an upstream.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { historyFillStatusKey } from '../../../src/constants/perps.history-fill';
import { fillStatus } from '../../fixtures/perps/history-fill-inputs';
import { FUNDING_HEAT_ACTIVE_S, FUNDING_HEAT_VIEW_KEY, fundingSeriesKey } from '../../../src/constants/perps.funding-history';
import { perpsFundingHeatSchema, perpsFundingHistorySchema } from '../../../src/contracts/perps/funding-history';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildHeatView, heatMarkets, hoursOf } from '../../../src/services/perps/perps.funding-history';
import { windowStart } from '../../../src/services/perps/perps.market-hourly';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { FUNDING_AT, HOUR_MS, LAST_CLOSED, fullSnapshot, gridRowsOf, marketHoursOfFunding, syntheticFundingTable, type FundingTable } from '../../fixtures/perps/funding-history-inputs';
import { viewStoreEntry } from '../../fixtures/perps/order-cost-inputs';
import { referenceStoreEntries } from '../../fixtures/perps/reference-inputs';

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

const mockReadGrid = jest.fn();
const mockReadMarket = jest.fn();
jest.mock('../../../src/repositories/prisma/perp-market-hourly.repository', () => ({
  PerpMarketHourlyRepository: class {
    readFundingGrid = mockReadGrid;
    readMarketHours = mockReadMarket;
  },
}));
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({ HistoricalStatsService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({ HistoricalChartService: { getInstance: () => ({}) } }));

let clock = FUNDING_AT + 5_000;
const COPY_AT = FUNDING_AT - 60_000;
let table: FundingTable = new Map();
let heatView: unknown = null;

type Heat = 'full' | 'none' | 'garbage' | 'empty';

async function keepCopies(o: { markets?: boolean; heat?: Heat } = {}): Promise<void> {
  const { markets = true, heat = 'full' } = o;
  mockStore.clear();
  mockSets.length = 0;
  if (markets) {
    mockStore.set('perp:raw_data', JSON.stringify(FULL_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 6_500));
    mockStore.set('hip3:universe', JSON.stringify({ ...FULL_HIP3, readAt: clock - 45_000, liveAt: clock - 17_000, comparison: null }));
    for (const [key, value] of referenceStoreEntries(clock - 60_000)) mockStore.set(key, value);
  }
  if (heat === 'none') return;
  const [key, value] = viewStoreEntry(FUNDING_HEAT_VIEW_KEY, COPY_AT, heat === 'garbage' ? { markets: 'nope' } : heat === 'empty' ? emptyView() : heatView);
  mockStore.set(key, value);
}

const emptyView = () => ({ readAtMs: COPY_AT, toHourMs: LAST_CLOSED, hours: 336, markets: [] as unknown[] });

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
  const snapshot = await fullSnapshot();
  const markets = heatMarkets(snapshot.perps);
  const wanted = new Set([...markets.map((m) => m.id), 'BTC', 'ETH', 'xyz:SOXL']);
  table = syntheticFundingTable({ ...snapshot, perps: { ...snapshot.perps, rows: snapshot.perps.rows.filter((row) => wanted.has(row.id)) } }, { days: 100, paidUntil: LAST_CLOSED - 3 * HOUR_MS });
  const from = windowStart(LAST_CLOSED, hoursOf(14));
  heatView = buildHeatView(markets, gridRowsOf(table, markets.map((m) => m.id), from, LAST_CLOSED), LAST_CLOSED, hoursOf(14), COPY_AT);
});

beforeEach(() => {
  clock = FUNDING_AT + 5_000;
  delete process.env.PERPS_FUNDING_ENABLED;
  // The fill's own state is tested at the end; the other tests read the answers of a table whose fill is off.
  process.env.PERPS_FUNDING_FILL_ENABLED = 'false';
  mockReadGrid.mockReset().mockImplementation(async () => {
    throw new Error('the database was queried from GET /perps/funding/heat');
  });
  mockReadMarket.mockReset().mockImplementation(async (id: string, from: number, to: number) => marketHoursOfFunding(table, id, from, to));
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /perps/funding/heat', () => {
  it('serves the grid as the contract says, with no query and no upstream, and sets the cache headers', async () => {
    await keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/funding/heat');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = perpsFundingHeatSchema.parse(res.body.data);
    expect(data).toMatchObject({ days: 14, updatedAt: COPY_AT });
    expect(data.grid).toMatchObject({ status: 'ok', source: ['liquidterminal'] });
    const grid = data.grid.data!;
    expect(grid.times).toHaveLength(336);
    expect(grid.markets).toHaveLength(60);
    expect(grid.basis).toBe('mixed');
    expect(grid.markets[0].oiUsd).toBeGreaterThanOrEqual(grid.markets[59].oiUsd as number);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toBe(`W/"perps-funding-heat-14-${COPY_AT}"`);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockReadGrid).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('answers the 7 day window as the end of the 14 day one', async () => {
    await keepCopies();
    const { app } = loadApp();
    const seven = perpsFundingHeatSchema.parse((await request(app).get('/perps/funding/heat?days=7')).body.data);
    const fourteen = perpsFundingHeatSchema.parse((await request(app).get('/perps/funding/heat?days=14')).body.data);
    expect(seven.days).toBe(7);
    expect(seven.grid.data!.times).toEqual(fourteen.grid.data!.times.slice(-168));
  });

  it('answers 304 with no body to a client that already has the ETag, and 200 once the copy has moved on', async () => {
    await keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/funding/heat');
    const again = await request(app).get('/perps/funding/heat').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    clock = COPY_AT + 2 * FUNDING_HEAT_ACTIVE_S * 1000 + 1;
    const later = await request(app).get('/perps/funding/heat').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.body.data.grid.status).toBe('stale');
    expect(later.headers.etag).toMatch(/-stale"$/);
  });

  it('says there is no copy before the scheduler has computed one: 200, unavailable, no data', async () => {
    await keepCopies({ heat: 'none' });
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding/heat');
    expect(res.status).toBe(200);
    expect(perpsFundingHeatSchema.parse(res.body.data).grid).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HEAT_NO_COPY] });
  });

  it('says warming, with no data and no zero, when the table is empty', async () => {
    await keepCopies({ heat: 'empty' });
    const { app } = loadApp();
    const data = perpsFundingHeatSchema.parse((await request(app).get('/perps/funding/heat')).body.data);
    expect(data.grid).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HISTORY_WARMING] });
  });

  it('treats a stored grid that does not match its shape as no copy', async () => {
    await keepCopies({ heat: 'garbage' });
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding/heat');
    expect(res.status).toBe(200);
    expect(res.body.data.grid.reasons).toEqual([PERPS_REASON.FUNDING_HEAT_NO_COPY]);
  });

  it.each([
    ['an unknown window', 'days=30'],
    ['a window that is not a number', 'days=week'],
    ['a window given twice', 'days=7&days=14'],
    ['a negative window', 'days=-7'],
  ])('answers 400 for %s', async (_name, query) => {
    await keepCopies();
    const { app } = loadApp();
    expect((await request(app).get(`/perps/funding/heat?${query}`)).status).toBe(400);
  });

  it('answers 503 with Retry-After when the page is switched off', async () => {
    await keepCopies();
    process.env.PERPS_FUNDING_ENABLED = 'false';
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding/heat');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('PERPS_FUNDING_HEAT_UNAVAILABLE');
  });
});

describe('GET /perps/funding/history', () => {
  it('serves a market from one bounded read, as parallel arrays with the basis, gaps and coverage, and sets the cache headers', async () => {
    await keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/funding/history?market=BTC&days=30');
    expect(res.status).toBe(200);
    const data = perpsFundingHistorySchema.parse(res.body.data);
    expect(data).toMatchObject({ market: 'BTC', days: 30 });
    expect(data.series).toMatchObject({ source: ['liquidterminal'] });
    const series = data.series.data!;
    expect([series.times.length, series.rates.length, series.paid.length]).toEqual([720, 720, 720]);
    expect(series.times.at(-1)).toBe(LAST_CLOSED);
    expect(series.basis).toBe('mixed');
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"perps-funding-history-BTC-30-\d+"$/);
    expect(mockReadMarket).toHaveBeenCalledTimes(1);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockSets).toEqual([fundingSeriesKey('BTC', 30)]);
  });

  it('defaults to 30 days, and serves a HIP-3 market, in any case, from its own rows', async () => {
    await keepCopies();
    const { app } = loadApp();
    const dflt = await request(app).get('/perps/funding/history?market=BTC');
    expect(dflt.body.data.days).toBe(30);
    const hip3 = await request(app).get('/perps/funding/history?market=XYZ:soxl&days=7');
    expect(hip3.status).toBe(200);
    expect(hip3.body.data).toMatchObject({ market: 'xyz:SOXL', days: 7 });
    expect(hip3.body.data.series.data.rates).toHaveLength(168);
    expect(mockReadMarket.mock.calls.at(-1)?.[0]).toBe('xyz:SOXL');
  });

  it('starts one read per series and TTL, however many requests come in: the others are served from the copy', async () => {
    await keepCopies();
    const { app } = loadApp();
    for (let i = 0; i < 6; i++) {
      await request(app).get('/perps/funding/history?market=BTC&days=90');
      await request(app).get('/perps/funding/history?market=btc&days=90');
    }
    expect(mockReadMarket).toHaveBeenCalledTimes(1);
  });

  it('answers 304 to a client that has the ETag', async () => {
    await keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/funding/history?market=ETH&days=7');
    const again = await request(app).get('/perps/funding/history?market=ETH&days=7').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
  });

  it('is partial, with where the table starts, when it is younger than the window, over all 90 days', async () => {
    await keepCopies();
    mockReadMarket.mockImplementation(async (id: string, from: number, to: number) => marketHoursOfFunding(table, id, Math.max(from, LAST_CLOSED - 8 * 24 * HOUR_MS), to));
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding/history?market=BTC&days=90');
    const data = perpsFundingHistorySchema.parse(res.body.data);
    expect(data.series.status).toBe('partial');
    expect(data.series.reasons).toContain(PERPS_REASON.FUNDING_HISTORY_WARMING);
    expect(data.series.data!.times).toHaveLength(2160);
    expect(data.series.data!.coverage.firstHourMs).toBeGreaterThan(data.series.data!.times[0]);
  });

  it('says warming, with no data, for an empty table', async () => {
    await keepCopies();
    mockReadMarket.mockResolvedValue([]);
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding/history?market=ETH&days=7');
    expect(res.status).toBe(200);
    expect(res.body.data.series).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HISTORY_WARMING] });
  });

  it('says the basis is sampled, and no paid rate is stored, while the paid reads are off', async () => {
    await keepCopies();
    table.forEach((hours, id) => table.set(id, hours.map((h) => ({ ...h, paid: null, sampled: h.sampled ?? h.paid }))));
    const { app } = loadApp();
    const data = perpsFundingHistorySchema.parse((await request(app).get('/perps/funding/history?market=BTC&days=7')).body.data);
    expect(data.series.data!.basis).toBe('sampled');
    expect(data.series.reasons).toContain(PERPS_REASON.FUNDING_PAID_NOT_STORED);
  });

  it.each([
    ['no market', 'days=7'],
    ['an empty market', 'market='],
    ['a market that is not a market id', 'market=BTC%20OR%201%3D1'],
    ['an unknown window', 'market=BTC&days=100'],
    ['a window that is not a number', 'market=BTC&days=week'],
    ['a window given twice', 'market=BTC&days=7&days=30'],
    ['a market given twice', 'market=BTC&market=ETH'],
    ['a negative window', 'market=BTC&days=-7'],
  ])('answers 400 for %s, before any read', async (_name, query) => {
    await keepCopies();
    const { app } = loadApp();
    const res = await request(app).get(`/perps/funding/history?${query}`);
    expect(res.status).toBe(400);
    expect(mockReadMarket).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('answers 404 for a market that is not in the list, before any key or read exists', async () => {
    await keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding/history?market=NOTAMARKET');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, code: 'PERPS_MARKET_UNKNOWN' });
    expect(mockReadMarket).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('answers 503 with Retry-After 5 before the first market snapshot, and when the page is switched off', async () => {
    await keepCopies({ markets: false });
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding/history?market=BTC');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('PERPS_FUNDING_HISTORY_UNAVAILABLE');
    process.env.PERPS_FUNDING_ENABLED = 'false';
    expect((await request(app).get('/perps/funding/history?market=BTC')).status).toBe(503);
  });

  it('answers 503 with Retry-After 2 when the read fails and no copy is kept', async () => {
    await keepCopies();
    mockReadMarket.mockRejectedValue(new Error('canceling statement due to statement timeout'));
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding/history?market=BTC&days=90');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('2');
  });
});

describe('the status of the start-up fill in GET /perps/funding/heat and GET /perps/funding/history', () => {
  it('says off, waiting or what the job stored, on both routes', async () => {
    await keepCopies();
    const off = await request(loadApp().app).get('/perps/funding/heat');
    expect(perpsFundingHeatSchema.parse(off.body.data).historyFill).toMatchObject({ kind: 'funding', state: 'off', depthDays: 14 });

    process.env.PERPS_FUNDING_FILL_ENABLED = 'true';
    const waiting = await request(loadApp().app).get('/perps/funding/heat');
    expect(perpsFundingHeatSchema.parse(waiting.body.data).historyFill.state).toBe('waiting');

    mockStore.set(historyFillStatusKey('funding'), JSON.stringify(fillStatus('funding')));
    const { app } = loadApp();
    const heat = await request(app).get('/perps/funding/heat');
    expect(perpsFundingHeatSchema.parse(heat.body.data).historyFill).toEqual(fillStatus('funding'));
    expect(heat.headers.etag).toMatch(/-fill-running-212\.371\.0"$/);
    const history = await request(app).get('/perps/funding/history?market=BTC&days=30');
    expect(history.status).toBe(200);
    expect(perpsFundingHistorySchema.parse(history.body.data).historyFill).toEqual(fillStatus('funding'));
    expect(history.headers.etag).toMatch(/-fill-running-212\.371\.0"$/);
    mockStore.delete(historyFillStatusKey('funding'));
  });
});

