/**
 * GET /hype/* through the real routes and service. Faked: Redis (the copies), the network and the database. With every copy
 * fresh, a request starts no upstream call and no query.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { hypeCopyKey, HYPE_INPUTS, type HypeInput } from '../../../src/constants/hype';
import { hypeBuybacksSchema } from '../../../src/contracts/hype/buybacks';
import { hypeOverviewSchema } from '../../../src/contracts/hype/overview';
import { hypeRevenueSchema } from '../../../src/contracts/hype/revenue';
import { hypeSupplySchema } from '../../../src/contracts/hype/supply';
import { DEC_7, inputsOfDec7 } from '../../fixtures/hype/answers';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const mockQueries: string[] = [];
const databaseThatThrows = (name: string) =>
  new Proxy(
    {},
    {
      get: (_target, property) => {
        mockQueries.push(`${name}.${String(property)}`);
        throw new Error('no database');
      },
    }
  );
jest.mock('../../../src/core/prisma.historical.service', () => ({
  prismaHistorical: databaseThatThrows('historical'),
  prismaHistoricalPages: databaseThatThrows('historical.pages'),
  prismaHistoricalAggregate: databaseThatThrows('historical.aggregate'),
}));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: databaseThatThrows('prisma') }));

const mockStore = new Map<string, string>();
const mockSets: string[] = [];
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string) => void mockSets.push(key),
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    subscribe: async () => undefined,
    isHealthy: () => true,
    getClient: () => ({ get: async () => null, ttl: async () => -1 }),
  },
}));

let clock = DEC_7;
const PAGES = { overview: hypeOverviewSchema, supply: hypeSupplySchema, buybacks: hypeBuybacksSchema, revenue: hypeRevenueSchema } as const;

function keepCopies(...except: HypeInput[]): void {
  mockStore.clear();
  const inputs = inputsOfDec7();
  for (const input of HYPE_INPUTS) {
    if (!except.includes(input)) mockStore.set(hypeCopyKey(input), JSON.stringify({ ...inputs[input], readAt: input === 'holders' || input === 'income' ? inputs[input]!.readAt : DEC_7 - 30_000 }));
  }
}

function loadApp(): { app: express.Express; upstream: jest.Mock } {
  jest.resetModules();
  const upstream = jest.fn(async (..._args: string[]) => {
    throw new Error('source down');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream);
  jest.spyOn(BaseApiService.prototype, 'get').mockImplementation(upstream);
  const app = express();
  app.use('/hype', (require('../../../src/routes/hype/hype.routes') as typeof import('../../../src/routes/hype/hype.routes')).default);
  return { app, upstream };
}

beforeEach(() => {
  clock = DEC_7;
  mockQueries.length = 0;
  mockSets.length = 0;
  delete process.env.HYPE_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe.each(Object.entries(PAGES))('GET /hype/%s', (page, schema) => {
  it('serves the contract with the cache headers, then 304 to the ETag it gave', async () => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get(`/hype/${page}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(schema.strict().safeParse(res.body.data).error?.issues ?? []).toEqual([]);
    expect(res.body.data.page).toMatchObject({ stale: false, unavailableBlocks: [] });
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(new RegExp(`^W/"hype-${page}-[0-9a-f]{16}"$`));
    const again = await request(app).get(`/hype/${page}`).set('If-None-Match', res.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
  });

  it('serves the last readings, dated and stale, when every source is down', async () => {
    keepCopies();
    clock = DEC_7 + 5 * 3_600_000;
    const { app, upstream } = loadApp();
    const res = await request(app).get(`/hype/${page}`);
    expect(res.status).toBe(200);
    expect(res.body.data.page.stale).toBe(true);
    expect(res.body.data.page.unavailableBlocks).toEqual([]);
    expect(res.body.data.page.newestReadAt).toBeLessThanOrEqual(DEC_7);
    await new Promise((resolve) => setImmediate(resolve));
    expect(upstream).toHaveBeenCalled();
    // A failed renewal writes nothing over the last reading.
    expect(mockSets).toEqual([]);
  });

  it('is 503 with Retry-After when nothing was ever read and the sources are down', async () => {
    mockStore.clear();
    const res = await request(loadApp().app).get(`/hype/${page}`);
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'HYPE_UNAVAILABLE' });
  });

  it('is 503 HYPE_DISABLED before anything is read when the section is off', async () => {
    keepCopies();
    process.env.HYPE_ENABLED = 'false';
    const { app, upstream } = loadApp();
    const res = await request(app).get(`/hype/${page}`);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('HYPE_DISABLED');
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
  });
});

describe('GET /hype/overview, partial', () => {
  it('one input down leaves the other blocks whole', async () => {
    keepCopies('holders', 'token');
    const res = await request(loadApp().app).get('/hype/overview');
    expect(res.status).toBe(200);
    const data = hypeOverviewSchema.parse(res.body.data);
    expect(data.holders).toMatchObject({ status: 'unavailable', data: null, reasons: ['HYPE_HOLDERS_NO_DATA'] });
    expect(data.supplyParts.status).toBe('unavailable');
    expect(data.glance).toMatchObject({ status: 'partial', data: { fullyDilutedUsd: null } });
    expect(data.price.status).toBe('ok');
  });

  it('a page renews only the inputs it shows, and never the ones that are fresh', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    await request(app).get('/hype/supply');
    await new Promise((resolve) => setImmediate(resolve));
    // Holders are 47 minutes old in this reading: their lists are asked, nothing else is.
    expect(new Set(upstream.mock.calls.map(([path]: string[]) => path))).toEqual(new Set(['/holders/HYPE', '/holders/stakedHYPE']));
    expect(mockQueries).toEqual([]);
  });
});
