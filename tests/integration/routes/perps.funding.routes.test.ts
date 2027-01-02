/**
 * GET /perps/funding through the real route and services. The only fakes: Redis (the copies the loops and
 * the scheduler keep) and the repository (our database). A request must never query the database, never call
 * an upstream, and answers from the last copy with the states the contract names.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { historyFillStatusKey } from '../../../src/constants/perps.history-fill';
import { fillStatus } from '../../fixtures/perps/history-fill-inputs';
import { FUNDING_HISTORY_VIEW_KEY } from '../../../src/constants/perps.funding';
import { perpsFundingSchema } from '../../../src/contracts/perps/funding';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { FUNDING_AT, digestOf, fullyCovered } from '../../fixtures/perps/funding-inputs';
import { viewStoreEntry } from '../../fixtures/perps/order-cost-inputs';
import { referenceStoreEntries } from '../../fixtures/perps/reference-inputs';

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

/** Our database: the page's history is read by the scheduler, never by a request. */
const mockReadDigest = jest.fn();
jest.mock('../../../src/repositories/prisma/perp-market-hourly.repository', () => ({
  PerpMarketHourlyRepository: class {
    readFundingDigest = mockReadDigest;
  },
}));
// The rest of the perps routes' imports reach services that are not under test here.
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({ HistoricalStatsService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({ HistoricalChartService: { getInstance: () => ({}) } }));

let clock = FUNDING_AT + 5_000;
const COPY_AT = FUNDING_AT - 30_000;

function keepCopies(o: { markets?: boolean; history?: 'full' | 'empty' | 'none' | 'sampled' | 'garbage'; categories?: boolean } = {}): void {
  const { markets = true, history = 'full', categories = true } = o;
  mockStore.clear();
  mockSets.length = 0;
  if (markets) {
    mockStore.set('perp:raw_data', JSON.stringify(FULL_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 6_500));
    mockStore.set('hip3:universe', JSON.stringify({ ...FULL_HIP3, readAt: clock - 45_000, liveAt: clock - 17_000, comparison: null }));
    if (categories) for (const [key, value] of referenceStoreEntries(clock - 60_000)) mockStore.set(key, value);
  }
  if (history === 'none') return;
  const ids = ['BTC', 'ETH', 'xyz:SOXL'];
  const markets_ =
    history === 'empty' ? [] : history === 'garbage' ? 'nope' : ids.map((id) => fullyCovered(id, history === 'sampled' ? 'sampled' : 'paid', { first: -0.00001, last: 0.00001 }));
  const [key, value] = viewStoreEntry(FUNDING_HISTORY_VIEW_KEY, COPY_AT, { ...digestOf([], COPY_AT), markets: markets_ });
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

beforeEach(() => {
  clock = FUNDING_AT + 5_000;
  delete process.env.PERPS_FUNDING_ENABLED;
  // The fill's own state is tested at the end; the other tests read the answers of a table whose fill is off.
  process.env.PERPS_FUNDING_FILL_ENABLED = 'false';
  mockReadDigest.mockReset().mockImplementation(async () => {
    throw new Error('the database was queried from a request');
  });
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /perps/funding', () => {
  it('serves the blocks as the contract says, with no query and no upstream, and sets the cache headers', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/funding');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = perpsFundingSchema.parse(res.body.data);
    expect(data.updatedAt).toBe(clock);
    for (const key of ['headline', 'lists', 'paid', 'pairs', 'cuts', 'flips', 'averages'] as const) expect([key, data[key].status]).toEqual([key, 'ok']);
    expect(data.headline.data!.all.markets).toBe(354);
    expect(data.pairs.data!.aboveFloor).toBe(4);
    expect(data.averages.data!.rows.find((row) => row.id === 'BTC')!['24h']).toMatchObject({ basis: 'paid', coverage: 1 });
    expect(data.averages.data!.rows.find((row) => row.id === 'ETH')!['24h'].avg).toBeCloseTo(0.00001, 12);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"perps-funding-\d+\.0-\d+"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockReadDigest).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('carries the same seq as /perps/markets, since both are built from the one snapshot', async () => {
    keepCopies();
    const { app } = loadApp();
    const markets = await request(app).get('/perps/markets');
    const funding = await request(app).get('/perps/funding');
    expect(funding.body.data.seq).toBe(markets.body.data.seq);
  });

  it('answers 304 with no body to a client that already has the ETag, and 200 once the history has moved on', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/funding');
    clock += 100;
    const again = await request(app).get('/perps/funding').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    // Past the 2 s memo of the snapshot a new snapshot carries a new seq: the ETag follows it.
    clock += 3_000;
    const later = await request(app).get('/perps/funding').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
  });

  it('answers the live blocks and says the history has no copy until the scheduler has computed it', async () => {
    keepCopies({ history: 'none' });
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding');
    expect(res.status).toBe(200);
    const data = perpsFundingSchema.parse(res.body.data);
    expect(data.headline.status).toBe('ok');
    expect(data.averages).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HISTORY_NO_COPY] });
    expect(data.flips.status).toBe('unavailable');
  });

  it('says the history is warming when the table is empty: unavailable blocks, never zeros', async () => {
    keepCopies({ history: 'empty' });
    const { app } = loadApp();
    const data = perpsFundingSchema.parse((await request(app).get('/perps/funding')).body.data);
    for (const block of [data.flips, data.averages]) expect(block).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HISTORY_WARMING] });
    expect(data.paid.status).toBe('ok');
  });

  it('is partial, with the reason, while only sampled rates are stored and most markets have no history', async () => {
    keepCopies({ history: 'sampled' });
    const { app } = loadApp();
    const data = perpsFundingSchema.parse((await request(app).get('/perps/funding')).body.data);
    expect(data.averages.status).toBe('partial');
    expect(data.averages.reasons).toContain(PERPS_REASON.FUNDING_PAID_NOT_STORED);
    const btc = data.averages.data!.rows.find((row) => row.id === 'BTC')!;
    expect(btc['30d']).toMatchObject({ basis: 'sampled', coverage: 1 });
    const unknown = data.averages.data!.rows.find((row) => row.id === 'SOL')!;
    expect(unknown['24h']).toEqual({ avg: null, avgYr: null, coverage: 0, hours: 0, basis: null });
  });

  it('treats a stored history that does not match its shape as no copy', async () => {
    keepCopies({ history: 'garbage' });
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding');
    expect(res.status).toBe(200);
    expect(res.body.data.averages.reasons).toEqual([PERPS_REASON.FUNDING_HISTORY_NO_COPY]);
  });

  it('says a history older than two of its periods is stale', async () => {
    clock = COPY_AT + 11 * 60_000;
    // Copies are written after the clock moves, so the market copies are as young as the answer needs.
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding');
    expect(res.body.data.averages.status).toBe('stale');
    expect(res.headers.etag).toMatch(/-stale"$/);
  });

  it('is partial without the categories copy', async () => {
    keepCopies({ categories: false });
    const { app } = loadApp();
    const data = perpsFundingSchema.parse((await request(app).get('/perps/funding')).body.data);
    expect(data.cuts).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.CATEGORIES_NO_COPY] });
    expect(data.cuts.data!.byCategory).toBeNull();
  });

  it('answers 503 with Retry-After before the first market snapshot, even with a history copy', async () => {
    keepCopies({ markets: false });
    const { app } = loadApp();
    const res = await request(app).get('/perps/funding');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'PERPS_FUNDING_UNAVAILABLE' });
    expect(mockReadDigest).not.toHaveBeenCalled();
  });

  it('answers 503 when the page is switched off', async () => {
    keepCopies();
    process.env.PERPS_FUNDING_ENABLED = 'false';
    const { app } = loadApp();
    expect((await request(app).get('/perps/funding')).status).toBe(503);
  });
});

describe('the status of the start-up fill in GET /perps/funding', () => {
  it('says off when the fill is switched off, waiting when it is on and has not reported, and what the job stored while it works', async () => {
    keepCopies();
    const off = await request(loadApp().app).get('/perps/funding');
    expect(perpsFundingSchema.parse(off.body.data).historyFill).toMatchObject({ kind: 'funding', state: 'off', marketsDone: 0, marketsTotal: 0, depthDays: 14 });

    process.env.PERPS_FUNDING_FILL_ENABLED = 'true';
    const waiting = await request(loadApp().app).get('/perps/funding');
    expect(perpsFundingSchema.parse(waiting.body.data).historyFill).toMatchObject({ state: 'waiting', marketsDone: 0 });
    expect(waiting.headers.etag).toMatch(/-fill-waiting-0\.0\.0"$/);

    mockStore.set(historyFillStatusKey('funding'), JSON.stringify(fillStatus('funding')));
    const running = await request(loadApp().app).get('/perps/funding');
    expect(perpsFundingSchema.parse(running.body.data).historyFill).toEqual(fillStatus('funding'));
    expect(running.headers.etag).toMatch(/-fill-running-212\.371\.0"$/);
    expect(running.headers.etag).not.toBe(waiting.headers.etag);
    expect(mockSets).toEqual([]);
  });
});

