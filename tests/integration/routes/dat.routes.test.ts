/** GET /dat/overview through the real routes, services and table. Faked: Redis, the network, the database, the rate limiter. */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { HYPE_COPY_TTL_S } from '../../../src/constants/hype';
import { datOverviewSchema } from '../../../src/contracts/dat/overview';
import { CANDLES_KEY, FIXTURES, NOW, OFF, spotStore } from '../../fixtures/dat/answers';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

let mockStore = new Map<string, string>();
const mockReads: string[] = [];
const mockWrites: [string, number | undefined][] = [];
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => {
      mockReads.push(key);
      if (mockStore.has('down')) throw new Error('redis down');
      return mockStore.get(key) ?? null;
    },
    set: async (key: string, value: string, ttl?: number) => {
      if (mockStore.has('down')) throw new Error('redis down');
      mockWrites.push([key, ttl]);
      mockStore.set(key, value);
    },
    subscribe: async () => undefined,
    isHealthy: () => true,
  },
}));

type Body = { type: string; req?: { coin: string } };
const DAY = 86_400_000;
let now = NOW;
/** What Hyperliquid answers. By default nothing: a request that asks it fails. */
let answerOf: (body: Body) => Promise<unknown>;
const upstream = jest.fn((_path: string, body: Body) => answerOf(body));
/** 300 daily candles up to the running day, as `candleSnapshot` gives them. */
const candles = async (body: Body): Promise<unknown> => {
  if (body.type !== 'candleSnapshot') throw new Error(`not expected here: ${body.type}`);
  const today = Math.floor(now / DAY) * DAY;
  return Array.from({ length: 300 }, (_, i) => ({ t: today - (299 - i) * DAY, c: String(60 + i / 100), v: '1000' }));
};
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
function loadApp(): express.Express {
  jest.resetModules();
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream as never);
  const app = express();
  app.use('/dat', (require('../../../src/routes/dat/dat.routes') as typeof import('../../../src/routes/dat/dat.routes')).default);
  app.use('/hype', (require('../../../src/routes/hype/hype.routes') as typeof import('../../../src/routes/hype/hype.routes')).default);
  return app;
}
beforeEach(() => {
  mockStore = spotStore();
  mockReads.length = 0;
  mockWrites.length = 0;
  now = NOW;
  answerOf = async () => Promise.reject(new Error('source down'));
  upstream.mockClear();
  delete process.env.DAT_ENABLED;
  delete process.env.HYPE_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.DAT_ENABLED;
  delete process.env.HYPE_ENABLED;
});

it('serves the contract with no upstream call, then 304 to the ETag it gave, from three Redis reads', async () => {
  const app = loadApp();
  const res = await request(app).get('/dat/overview');
  expect(res.status).toBe(200);
  expect(datOverviewSchema.parse(res.body.data)).toEqual(res.body.data);
  expect((await request(app).get('/dat/overview').set('If-None-Match', res.headers.etag)).status).toBe(304);
  expect([...mockReads].sort()).toEqual(['hype:section:candles:v1', 'spot:raw_data', 'spot:raw_data:updated_at']);
  expect(upstream).not.toHaveBeenCalled();
});

it.each([['nothing in Redis', new Map<string, string>()], ['Redis down', new Map([['down', '']])]])('%s: the statements stay, the market figures are null with a reason', async (_what, store) => {
  mockStore = store;
  const res = await request(loadApp()).get('/dat/overview');
  expect(res.status).toBe(200);
  const data = datOverviewSchema.parse(res.body.data);
  expect(data.market).toEqual({ status: 'unavailable', readAt: null, reasons: ['DAT_MARKET_NO_DATA'], data: null });
  expect(data.closes).toEqual({ status: 'unavailable', readAt: null, reasons: ['DAT_CLOSES_NO_DATA'], data: null });
  expect([data.sum.shareOfCirculating, data.sum.shareOfTotal, data.sum.valueUsd]).toEqual([null, null, null]);
  for (const company of data.companies) expect([company.shareOfCirculating, company.shareOfTotal, company.valueUsd]).toEqual([null, null, null]);
  expect(data.statements).toHaveLength(12);
});

describe('the daily closes', () => {
  const closesOf = async (app: express.Express) => datOverviewSchema.parse((await request(app).get('/dat/overview')).body.data).closes;
  const cold = (): Map<string, string> => {
    const store = spotStore();
    store.delete(CANDLES_KEY);
    return store;
  };
  const candleCalls = (): number => upstream.mock.calls.filter(([, body]) => body.type === 'candleSnapshot').length;

  it('DAT page opened first, cold cache: it gets them itself, once, into the copy the HYPE pages read', async () => {
    mockStore = cold();
    answerOf = candles;
    const app = loadApp();
    const first = await Promise.all([closesOf(app), closesOf(app), closesOf(app)]);
    for (const closes of first) {
      expect(closes).toMatchObject({ status: 'ok', readAt: NOW, reasons: [] });
      expect(closes.data!.days[0]).toBe('2026-03-31');
      expect(closes.data!.days.at(-1)).toBe('2026-12-21');
    }
    // One read of the source: a series for HYPE, BTC, ETH and SOL, the one the HYPE section makes.
    expect(upstream.mock.calls.map(([, body]) => body.req?.coin)).toEqual(['@107', 'BTC', 'ETH', 'SOL']);
    expect(mockWrites).toEqual([[CANDLES_KEY, HYPE_COPY_TTL_S]]);
    // Nobody makes it again: not the next visitors that day, not a HYPE page opened after this one.
    for (const later of [60_000, 6 * 3_600_000]) {
      now = NOW + later;
      expect((await closesOf(app)).status).toBe('ok');
    }
    now = NOW + 60_000;
    await request(app).get('/hype/revenue');
    expect(candleCalls()).toBe(4);
  });

  it('opened with a HYPE page at the same time, the two share one read', async () => {
    mockStore = cold();
    answerOf = candles;
    const app = loadApp();
    await Promise.all([closesOf(app), request(app).get('/hype/revenue')]);
    expect(candleCalls()).toBe(4);
  });

  it('are renewed once the UTC day has turned, behind the answer that asks for it', async () => {
    answerOf = candles;
    const app = loadApp();
    expect((await closesOf(app)).status).toBe('ok');
    now = NOW + DAY;
    expect(await closesOf(app)).toMatchObject({ status: 'stale', reasons: ['DAT_CLOSES_BEHIND'] });
    await settle();
    now += 60_000;
    const closes = await closesOf(app);
    expect([closes.status, closes.data!.days.at(-1), candleCalls()]).toEqual(['ok', '2026-12-22', 4]);
  });

  it('source down: null with a reason, asked again after the pause of the HYPE section and not before', async () => {
    mockStore = cold();
    const app = loadApp();
    const missing = { status: 'unavailable', readAt: null, reasons: ['DAT_CLOSES_NO_DATA'], data: null };
    expect(await closesOf(app)).toEqual(missing);
    now = NOW + 20_000;
    expect(await closesOf(app)).toEqual(missing);
    expect(candleCalls()).toBe(4);
    answerOf = candles;
    now = NOW + 60_000;
    expect((await closesOf(app)).status).toBe('ok');
    expect(candleCalls()).toBe(8);
  });

  it('source slow: the statements do not wait past three seconds, and the next answer has the closes', async () => {
    mockStore = cold();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    answerOf = async (body) => (await held, candles(body));
    const app = loadApp();
    const started = process.hrtime.bigint();
    expect((await closesOf(app)).status).toBe('unavailable');
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(5_000);
    release();
    await settle();
    now = NOW + 60_000;
    expect((await closesOf(app)).status).toBe('ok');
    expect(candleCalls()).toBe(4);
  });

  it('HYPE section switched off: the copy is served, and nothing is read', async () => {
    process.env.HYPE_ENABLED = 'false';
    expect((await closesOf(loadApp())).status).toBe('ok');
    mockStore = cold();
    expect((await closesOf(loadApp())).status).toBe('unavailable');
    expect(upstream).not.toHaveBeenCalled();
  });
});

it('answers 503 when it is off, before anything is read', async () => {
  process.env.DAT_ENABLED = 'false';
  const res = await request(loadApp()).get('/dat/overview');
  expect([res.status, res.body]).toEqual([503, OFF]);
  expect(mockReads).toEqual([]);
});

it.each(FIXTURES)('$file is what the service answers', async ({ file, make }) => {
  const recorded = readFileSync(join(__dirname, '../../fixtures/dat', file), 'utf8').trim();
  expect(await make()).toBe(recorded);
  datOverviewSchema.parse(JSON.parse(recorded).data);
});
