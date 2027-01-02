/** GET /stablecoins/* through the real routes and service. Faked: Redis (the recorded copies), the network, the database, the rate limiter. */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { stableFlowsSchema } from '../../../src/contracts/stable/flows';
import { stableOverviewSchema } from '../../../src/contracts/stable/overview';
import { stablePegSchema } from '../../../src/contracts/stable/peg';
import { stableReserveYieldSchema } from '../../../src/contracts/stable/reserve-yield';
import { stablecoinSchema } from '../../../src/contracts/stable/stablecoin';
import { stableSupplySchema } from '../../../src/contracts/stable/supply';
import { ERRORS, NOW, recordedWorld } from '../../fixtures/stable/answers';

jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: (_req: Request, _res: Response, next: NextFunction): void => next() }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/repositories/prisma/stable-reserve-day.repository', () => ({
  StableReserveDayRepository: class {
    readDays = async () => [];
  },
}));
jest.mock('../../../src/repositories/prisma/stable-flow-hourly.repository', () => ({ StableFlowHourlyRepository: class {} }));
// Their own suites cover them; here they have nothing in memory.
jest.mock('../../../src/services/hip3/hip3.digest.service', () => ({ Hip3DigestService: { getInstance: () => ({ get: async () => null }) } }));
jest.mock('../../../src/services/spot/tokenHolders.service', () => ({
  TokenHoldersService: {
    getInstance: () => ({
      getHoldersPage: async () => {
        throw new Error('no list');
      },
    }),
  },
}));

let mockStore = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string) => void mockStore.set(key, value),
    subscribe: async () => undefined,
    isHealthy: () => true,
    getClient: () => ({}),
  },
}));

function loadApp(): { app: express.Express; upstream: jest.Mock } {
  jest.resetModules();
  const upstream = jest.fn(async () => {
    throw new Error('source down');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const app = express();
  app.use('/stablecoins', (require('../../../src/routes/stable/stable.routes') as typeof import('../../../src/routes/stable/stable.routes')).default);
  return { app, upstream };
}

beforeEach(async () => {
  mockStore = new Map((await recordedWorld()).store);
  delete process.env.STABLE_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => NOW);
});
const realFetch = global.fetch;
afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = realFetch;
});

describe.each([
  ['/stablecoins/overview', stableOverviewSchema],
  ['/stablecoins/supply', stableSupplySchema],
  ['/stablecoins/peg', stablePegSchema],
  ['/stablecoins/peg?history=all', stablePegSchema],
  ['/stablecoins/flows', stableFlowsSchema],
  ['/stablecoins/reserve-yield', stableReserveYieldSchema],
  ['/stablecoins/stablecoin?symbol=usdc', stablecoinSchema],
  ['/stablecoins/stablecoin?symbol=USDT0&history=7d', stablecoinSchema],
  ['/stablecoins/stablecoin?symbol=Usde', stablecoinSchema],
])('GET %s', (url, schema) => {
  it('serves the contract from the copies, then 304 to the ETag it gave', async () => {
    const { app } = loadApp();
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    schema.parse(res.body.data);
    expect((await request(app).get(url).set('If-None-Match', res.headers.etag)).status).toBe(304);
  });

  it('answers 503 when the section is off, before anything is read', async () => {
    process.env.STABLE_ENABLED = 'false';
    const { app, upstream } = loadApp();
    const off = await request(app).get(url);
    expect([off.status, off.body]).toEqual([503, ERRORS['off.503.json'].body]);
    expect(upstream).not.toHaveBeenCalled();
  });
});

it('answers 503 with Retry-After when nothing could be read', async () => {
  mockStore.clear();
  const { app } = loadApp();
  for (const url of ['/stablecoins/overview', '/stablecoins/supply', '/stablecoins/peg', '/stablecoins/flows', '/stablecoins/stablecoin?symbol=USDC']) {
    const res = await request(app).get(url);
    expect([url, res.status, res.headers['retry-after'], res.body]).toEqual([url, 503, '5', ERRORS['down.503.json'].body]);
  }
});

describe('the parameters', () => {
  it.each([
    '/stablecoins/stablecoin',
    '/stablecoins/stablecoin?symbol=',
    '/stablecoins/stablecoin?symbol=USDC&symbol=USDE',
    '/stablecoins/stablecoin?symbol=%3Cscript%3E',
    '/stablecoins/stablecoin?symbol=ABCDEFGHIJKLMNOPQ',
    '/stablecoins/peg?history=1y',
    '/stablecoins/peg?history=7d&history=all',
  ])('refuses %s', async (url) => {
    const { app, upstream } = loadApp();
    expect((await request(app).get(url)).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(['unknown-symbol.404.json', 'not-counted.404.json'])('%s: nothing is read', async (file) => {
    const { route, body } = ERRORS[file];
    const { app, upstream } = loadApp();
    const res = await request(app).get(route);
    expect([res.status, res.body]).toEqual([404, body]);
    expect(upstream).not.toHaveBeenCalled();
  });
});
