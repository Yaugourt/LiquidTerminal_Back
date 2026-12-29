/**
 * GET /hip4/calibration and GET /perps/stop-book through the real routers, with the two switches as they ship: off.
 * Neither route may touch the network, Redis or a table.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { HIP4_CALIBRATION_REASON, hip4CalibrationSchema } from '../../../src/contracts/hip4/calibration';
import { STOP_BOOK_REASON, stopBookSchema } from '../../../src/contracts/perps/stop-book';

process.env.HL_INDEXER_API_KEY = 'test-key';
jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass, hip4CandlesRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockClient = jest.fn();
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: async () => null, set: async () => undefined, mget: async () => [], subscribe: async () => undefined, isHealthy: () => true, getClient: () => mockClient() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({ HistoricalStatsService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({ HistoricalChartService: { getInstance: () => ({}) } }));

const realFetch = global.fetch;
const upstream = jest.fn(async () => {
  throw new Error('an upstream was called');
});
let app: express.Express;
beforeAll(async () => {
  delete process.env.HIP4_CALIBRATION_ENABLED;
  delete process.env.PERPS_STOP_BOOK_ENABLED;
  global.fetch = upstream as unknown as typeof fetch;
  app = express();
  app.use('/hip4', (await import('../../../src/routes/hip4/hip4.routes')).default);
  app.use('/perps', (await import('../../../src/routes/perps/perps.routes')).default);
});
beforeEach(() => mockClient.mockReset());
afterAll(() => {
  global.fetch = realFetch;
});

it('GET /hip4/calibration, off: 200, not collected, nothing read, then 304', async () => {
  const res = await request(app).get('/hip4/calibration');
  expect(res.status).toBe(200);
  expect(hip4CalibrationSchema.parse(res.body.data).block.reasons).toEqual([HIP4_CALIBRATION_REASON.OFF]);
  expect((await request(app).get('/hip4/calibration').set('If-None-Match', res.headers.etag)).status).toBe(304);
  expect(upstream).not.toHaveBeenCalled();
  expect(mockClient).not.toHaveBeenCalled();
});

it('GET /perps/stop-book, off: 200, three markets not collected, nothing read, then 304', async () => {
  const res = await request(app).get('/perps/stop-book');
  expect(res.status).toBe(200);
  for (const market of stopBookSchema.parse(res.body.data).markets) expect(market.block.reasons).toEqual([STOP_BOOK_REASON.OFF]);
  expect((await request(app).get('/perps/stop-book').set('If-None-Match', res.headers.etag)).status).toBe(304);
  expect(upstream).not.toHaveBeenCalled();
  expect(mockClient).not.toHaveBeenCalled();
});

it('with a switch on and Redis away, an answer is an error, never a figure', async () => {
  mockClient.mockImplementation(() => {
    throw new Error('Redis is away');
  });
  process.env.HIP4_CALIBRATION_ENABLED = 'true';
  process.env.PERPS_STOP_BOOK_ENABLED = 'true';
  expect((await request(app).get('/hip4/calibration')).status).toBe(500);
  expect((await request(app).get('/perps/stop-book')).status).toBe(500);
  expect(upstream).not.toHaveBeenCalled();
  delete process.env.HIP4_CALIBRATION_ENABLED;
  delete process.env.PERPS_STOP_BOOK_ENABLED;
});
