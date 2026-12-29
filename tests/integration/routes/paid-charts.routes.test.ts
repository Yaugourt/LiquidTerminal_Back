/**
 * GET /vaults/hlp/daily and GET /portfolio-margin/funding-vs-loan through the real routes, with the two switches as they
 * ship: off. Neither route may touch the network, Redis or a table.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { FUNDING_LOAN_REASON, pmFundingLoanSchema } from '../../../src/contracts/portfolio-margin/funding-loan';
import { HLP_DAILY_REASON, vaultsHlpDailySchema } from '../../../src/contracts/vaults/hlp-daily';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, vaultPageRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockClient = jest.fn(() => {
  throw new Error('Redis was asked');
});
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: async () => null, set: async () => undefined, subscribe: async () => undefined, isHealthy: () => true, getClient: () => mockClient() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const realFetch = global.fetch;
const upstream = jest.fn(async () => {
  throw new Error('an upstream was called');
});
let app: express.Express;
beforeAll(async () => {
  delete process.env.VAULTS_HLP_DAILY_ENABLED;
  delete process.env.PM_FUNDING_VS_LOAN_ENABLED;
  global.fetch = upstream as unknown as typeof fetch;
  app = express();
  app.use('/vaults', (await import('../../../src/routes/vaults/vaults-pages.routes')).default);
  app.use('/portfolio-margin', (await import('../../../src/routes/portfolio-margin/pm.v2.routes')).default);
});
afterAll(() => {
  global.fetch = realFetch;
});

it.each(['/vaults/hlp/daily', '/portfolio-margin/funding-vs-loan'])('GET %s, off: 200, nothing collected, nothing read, then 304', async (url) => {
  const res = await request(app).get(url);
  expect(res.status).toBe(200);
  const reasons = url.startsWith('/vaults')
    ? Object.values(vaultsHlpDailySchema.parse(res.body.data)).flatMap((block) => block.reasons)
    : pmFundingLoanSchema.parse(res.body.data).block.reasons;
  expect(new Set(reasons)).toEqual(new Set([url.startsWith('/vaults') ? HLP_DAILY_REASON.OFF : FUNDING_LOAN_REASON.OFF]));
  expect((await request(app).get(url).set('If-None-Match', res.headers.etag)).status).toBe(304);
  expect(upstream).not.toHaveBeenCalled();
  expect(mockClient).not.toHaveBeenCalled();
});

it('switched on with Redis away, an answer is an error, never a figure', async () => {
  process.env.VAULTS_HLP_DAILY_ENABLED = 'true';
  process.env.PM_FUNDING_VS_LOAN_ENABLED = 'true';
  expect((await request(app).get('/vaults/hlp/daily')).status).toBe(500);
  expect((await request(app).get('/portfolio-margin/funding-vs-loan')).status).toBe(500);
  expect(upstream).not.toHaveBeenCalled();
  delete process.env.VAULTS_HLP_DAILY_ENABLED;
  delete process.env.PM_FUNDING_VS_LOAN_ENABLED;
});
