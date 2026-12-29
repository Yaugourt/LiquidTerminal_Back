/** GET /dat/overview through the real route, service and table. Faked: Redis, the network, the rate limiter. */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { datOverviewSchema } from '../../../src/contracts/dat/overview';
import { FIXTURES, NOW, OFF, spotStore } from '../../fixtures/dat/answers';

jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: (_req: Request, _res: Response, next: NextFunction): void => next() }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

let mockStore = new Map<string, string>();
const mockReads: string[] = [];
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => {
      mockReads.push(key);
      if (mockStore.has('down')) throw new Error('redis down');
      return mockStore.get(key) ?? null;
    },
  },
}));

const upstream = jest.fn(async () => {
  throw new Error('no upstream call');
});
const realFetch = global.fetch;
function loadApp(): express.Express {
  jest.resetModules();
  const app = express();
  app.use('/dat', (require('../../../src/routes/dat/dat.routes') as typeof import('../../../src/routes/dat/dat.routes')).default);
  return app;
}
beforeEach(() => {
  mockStore = spotStore();
  mockReads.length = 0;
  upstream.mockClear();
  global.fetch = upstream as unknown as typeof fetch;
  delete process.env.DAT_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = realFetch;
  delete process.env.DAT_ENABLED;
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
