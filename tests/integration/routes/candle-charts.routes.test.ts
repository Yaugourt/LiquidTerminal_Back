/**
 * GET /hip3/off-hours, GET /hip3/new-market-volume and GET /spot/perp-gap through the real routes, with the three switches
 * as they ship: off. No route may touch the network, Redis or a table.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { NEW_MARKET_VOLUME_REASON, hip3NewMarketVolumeSchema } from '../../../src/contracts/hip3/new-market-volume';
import { OFF_HOURS_REASON, hip3OffHoursSchema } from '../../../src/contracts/hip3/off-hours';
import { PERP_GAP_REASON, spotPerpGapSchema } from '../../../src/contracts/spot/perp-gap';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockClient = jest.fn();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: { get: async () => null, set: async () => undefined, mget: async () => [], subscribe: async () => undefined, isHealthy: () => true, getClient: () => mockClient() },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const SWITCHES = ['HIP3_OFF_HOURS_ENABLED', 'HIP3_NEW_MARKET_VOLUME_ENABLED', 'SPOT_PERP_GAP_ENABLED'];
const realFetch = global.fetch;
const upstream = jest.fn(async () => {
  throw new Error('an upstream was called');
});
let app: express.Express;
beforeAll(async () => {
  for (const name of SWITCHES) delete process.env[name];
  global.fetch = upstream as unknown as typeof fetch;
  app = express();
  app.use('/hip3', (await import('../../../src/routes/hip3/hip3.routes')).default);
  app.use('/spot', (await import('../../../src/routes/spot/spot.routes')).default);
});
beforeEach(() => mockClient.mockReset());
afterAll(() => {
  global.fetch = realFetch;
});

it.each([
  ['/hip3/off-hours', hip3OffHoursSchema, OFF_HOURS_REASON.OFF],
  ['/hip3/new-market-volume', hip3NewMarketVolumeSchema, NEW_MARKET_VOLUME_REASON.OFF],
  ['/spot/perp-gap', spotPerpGapSchema, PERP_GAP_REASON.OFF],
])('GET %s, off: 200, not collected, nothing read, then 304', async (path, schema, reason) => {
  const res = await request(app).get(path);
  expect(res.status).toBe(200);
  expect(schema.parse(res.body.data).block).toMatchObject({ status: 'unavailable', reasons: [reason], data: null });
  expect((await request(app).get(path).set('If-None-Match', res.headers.etag)).status).toBe(304);
  expect(upstream).not.toHaveBeenCalled();
  expect(mockClient).not.toHaveBeenCalled();
});
