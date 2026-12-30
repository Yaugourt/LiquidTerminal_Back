/** GET /stablecoins/flows/history and /validators/queue/history through the real routes and services. Faked: the database, Redis, the rate limiter. */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { stableFlowsHistorySchema } from '../../../src/contracts/stable/flows-history';
import { validatorsQueueHistorySchema } from '../../../src/contracts/validators/queue-history';

const mockLimiter = jest.fn((_req: Request, _res: Response, next: NextFunction): void => next());
const mockHours = jest.fn();
const mockDays = jest.fn();
jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: (req: Request, res: Response, next: NextFunction): void => mockLimiter(req, res, next) }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({
  prismaHistorical: {},
  prismaHistoricalPages: { stableFlowHourly: { findMany: (args: unknown) => mockHours(args) }, validatorQueueDay: { findMany: (args: unknown) => mockDays(args) } },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: async () => null, set: async () => undefined, subscribe: async () => undefined, isHealthy: () => true, getClient: () => ({}) } }));
// What the other routes of the two routers bring with them.
jest.mock('../../../src/services/hip3/hip3.digest.service', () => ({ Hip3DigestService: { getInstance: () => ({ get: async () => null }) } }));
jest.mock('../../../src/services/spot/tokenHolders.service', () => ({ TokenHoldersService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/staking/stakedHolders.service', () => ({ StakedHoldersService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/staking/unstaking.service', () => ({ UnstakingService: { getInstance: () => ({}) } }));

function loadApp(): express.Express {
  jest.resetModules();
  const app = express();
  app.use('/stablecoins', (require('../../../src/routes/stable/stable.routes') as typeof import('../../../src/routes/stable/stable.routes')).default);
  app.use('/validators', (require('../../../src/routes/validators/validators.routes') as typeof import('../../../src/routes/validators/validators.routes')).default);
  return app;
}

const NOW = Date.UTC(2027, 0, 12, 12, 34);
const SWITCHES = ['STABLE_ENABLED', 'STABLE_FLOWS_HOURLY_ENABLED', 'VALIDATORS_ENABLED', 'VALIDATORS_QUEUE_DAILY_ENABLED'];
const realFetch = global.fetch;
const upstream = jest.fn(async () => {
  throw new Error('no upstream call is expected');
});
beforeEach(() => {
  SWITCHES.forEach((name) => delete process.env[name]);
  jest.spyOn(Date, 'now').mockImplementation(() => NOW);
  global.fetch = upstream as unknown as typeof fetch;
  mockLimiter.mockClear();
  upstream.mockClear();
  mockHours.mockReset().mockResolvedValue([{ hourStart: new Date('2027-01-12T11:00:00Z'), inUsd: 10, inCredits: 2, linkedUsd: 5, outUsd: 4, outSends: 1 }]);
  mockDays.mockReset().mockResolvedValue([{ day: new Date('2027-01-12T00:00:00Z'), queuedHype: 12.5, withdrawals: 3, addresses: 2, next24hHype: 1, readAt: new Date('2027-01-12T00:05:00Z') }]);
});
afterEach(() => {
  jest.restoreAllMocks();
  SWITCHES.forEach((name) => delete process.env[name]);
  global.fetch = realFetch;
});

describe.each([
  { url: '/stablecoins/flows/history', schema: stableFlowsHistorySchema, table: mockHours, recorder: 'STABLE_FLOWS_HOURLY_ENABLED', section: 'STABLE_ENABLED', off: 'STABLE_FLOWS_HISTORY_OFF', noData: 'STABLE_FLOWS_NO_DATA', disabled: 'STABLE_DISABLED' },
  { url: '/validators/queue/history', schema: validatorsQueueHistorySchema, table: mockDays, recorder: 'VALIDATORS_QUEUE_DAILY_ENABLED', section: 'VALIDATORS_ENABLED', off: 'VALIDATORS_QUEUE_HISTORY_OFF', noData: 'VALIDATORS_HISTORY_NO_DATA', disabled: 'VALIDATORS_DISABLED' },
])('GET $url', ({ url, schema, table, recorder, section, off, noData, disabled }) => {
  it('serves the contract behind the limiter from one read, then 304 to the ETag it gave', async () => {
    const app = loadApp();
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(schema.parse(res.body.data).status).toBe('ok');
    expect((await request(app).get(url).set('If-None-Match', res.headers.etag)).status).toBe(304);
    expect(table).toHaveBeenCalledTimes(1);
    expect(mockLimiter).toHaveBeenCalledTimes(2);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(['?days=7', '?history=all', '?x='])('refuses %s before anything is read', async (query) => {
    expect((await request(loadApp()).get(`${url}${query}`)).status).toBe(400);
    expect(table).not.toHaveBeenCalled();
  });

  it('is 200 and unavailable while the record is switched off', async () => {
    process.env[recorder] = 'false';
    const res = await request(loadApp()).get(url);
    expect([res.status, res.body.data.status, res.body.data.data, res.body.data.reasons]).toEqual([200, 'unavailable', null, [off]]);
    expect(table).not.toHaveBeenCalled();
  });

  it('is 200 and unavailable when the database is down', async () => {
    table.mockRejectedValue(new Error('no database'));
    const res = await request(loadApp()).get(url);
    expect([res.status, res.body.data.status, res.body.data.data, res.body.data.reasons]).toEqual([200, 'unavailable', null, [noData]]);
  });

  it('answers 503 like its section when the section is off', async () => {
    process.env[section] = 'false';
    const res = await request(loadApp()).get(url);
    expect([res.status, res.body.code]).toEqual([503, disabled]);
    expect(table).not.toHaveBeenCalled();
  });
});
