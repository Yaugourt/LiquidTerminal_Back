/**
 * GET /hip4/settled through the real router, service, reader and store. The only fakes: Redis (the copies the loops keep
 * and the store the tracker writes), a `fetch` and HTTP clients that throw, a database that throws: they prove that a
 * request starts no call to Hyperliquid or the data indexer and makes no query or write.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { hip4SettledSchema, type Hip4Settled } from '../../../src/contracts/hip4/settled';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { HIP4_MARKETS_KEY, HIP4_SEARCH_MAX_LENGTH, HIP4_SPOT_RAW_AT_KEY, HIP4_SPOT_RAW_KEY } from '../../../src/constants/hip4';
import { RECORDED_AT, RECORDED_SPOT_AT, RECORDED_SPOT_RAW, recordedCopy } from '../../fixtures/hip4/recorded';
import results from '../../fixtures/hip4/settled-results-2026-12-07.json';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

/** A database that fails the test the moment anything touches it. */
const mockQueries: string[] = [];
const databaseThatThrows = (name: string) =>
  new Proxy(
    {},
    {
      get: (_target, property) => {
        mockQueries.push(`${name}.${String(property)}`);
        throw new Error('the database was touched from a request');
      },
    }
  );
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: databaseThatThrows('historical.aggregate'), prismaHistoricalPages: databaseThatThrows('historical.pages') }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: databaseThatThrows('prisma') }));

const mockStore = new Map<string, string>();
const mockWrites: string[] = [];
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string) => {
      mockWrites.push(key);
    },
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    isHealthy: () => true,
    getClient: () => ({
      get: async (key: string) => mockStore.get(key) ?? null,
      mget: async (...keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
      multi: () => {
        mockWrites.push('multi');
        throw new Error('a request wrote');
      },
    }),
  },
}));

/** The requests are made just after the list the tracker followed was read. */
const clock = RECORDED_AT + 2_000;
/** The store as the tracker leaves it after reading the recorded history, made once by the real tracker. */
let followed: Map<string, string>;

beforeAll(async () => {
  const { FakeSettledIo, trackerHarness } = require('../../fixtures/hip4/settled') as typeof import('../../fixtures/hip4/settled');
  const io = new FakeSettledIo();
  const harness = trackerHarness(io);
  harness.provider.rows = (results.rows as unknown[][]).map((values) => Object.fromEntries(results.fields.map((field, at) => [field, values[at]])));
  await harness.run(10 * 60_000);
  followed = new Map(io.values);
});

function keepCopies(o: { markets?: boolean; store?: boolean } = {}): void {
  const { markets = true, store = true } = o;
  mockStore.clear();
  mockWrites.length = 0;
  mockQueries.length = 0;
  if (store) for (const [key, value] of followed) mockStore.set(key, value);
  if (markets) mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(recordedCopy()));
  mockStore.set(HIP4_SPOT_RAW_KEY, RECORDED_SPOT_RAW);
  mockStore.set(HIP4_SPOT_RAW_AT_KEY, String(RECORDED_SPOT_AT));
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
  const { HyperliquidOutcomeClient } = require('../../../src/clients/hyperliquid/outcome/outcome.client') as typeof import('../../../src/clients/hyperliquid/outcome/outcome.client');
  jest.spyOn(HyperliquidOutcomeClient.prototype, 'settledOutcome').mockImplementation(upstream);
  jest.spyOn(HyperliquidOutcomeClient.prototype, 'outcomeMeta').mockImplementation(upstream);
  const { HypeDexerHip4Client } = require('../../../src/clients/hypedexer/rest/hip4/hip4.client') as typeof import('../../../src/clients/hypedexer/rest/hip4/hip4.client');
  jest.spyOn(HypeDexerHip4Client.prototype, 'getSettlements').mockImplementation(upstream);
  jest.spyOn(HypeDexerHip4Client.prototype, 'getMarkets').mockImplementation(upstream);
  const app = express();
  app.use('/hip4', (require('../../../src/routes/hip4/hip4.routes') as typeof import('../../../src/routes/hip4/hip4.routes')).default);
  return { app, upstream };
}

beforeEach(() => {
  delete process.env.HIP4_ENABLED;
  delete process.env.HIP4_SETTLEMENTS_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  delete process.env.HIP4_SETTLEMENTS_ENABLED;
});

async function tabOf(app: express.Express, path: string): Promise<Hip4Settled> {
  const res = await request(app).get(path);
  expect([path, res.status]).toEqual([path, 200]);
  return hip4SettledSchema.parse(res.body.data);
}

describe('GET /hip4/settled', () => {
  it('serves the blocks as the contract says, with the cache headers, and starts no upstream call, query or write', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip4/settled');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip4-settled-[0-9a-f]{16}"$/);
    const tab = hip4SettledSchema.parse(res.body.data);
    expect([tab.glance.data?.results, tab.table.data?.total, tab.table.data?.rows.length, tab.table.data?.size]).toEqual([896, 896, 25, 25]);
    const again = await request(app).get('/hip4/settled').set('If-None-Match', res.headers.etag);
    expect([again.status, again.text]).toEqual([304, '']);
    expect(upstream).not.toHaveBeenCalled();
    expect([mockQueries, mockWrites]).toEqual([[], []]);
  });

  it('applies the filters, the sort and the page it was asked, and echoes the filters', async () => {
    keepCopies();
    const { app } = loadApp();
    const tab = await tabOf(app, '/hip4/settled?category=recurring&deployer=PROTOCOL&result=yes&detail=price&q=%20HYPE%20&sort=delay&dir=asc&page=2&size=25');
    expect(tab.filters).toEqual({ category: 'recurring', deployer: 'protocol', result: 'yes', detail: 'price', q: 'HYPE' });
    const table = tab.table.data!;
    expect([table.page, table.size, table.sort, table.dir]).toEqual([2, 25, 'delay', 'asc']);
    expect(table.rows.every((row) => row.result.kind === 'yes' && row.title!.includes('HYPE'))).toBe(true);
    expect((await tabOf(app, '/hip4/settled?deployer=Out')).table.data).toMatchObject({ total: 0, rows: [] });
    expect((await tabOf(app, `/hip4/settled?q=${'a'.repeat(HIP4_SEARCH_MAX_LENGTH)}&sort=closes`)).table.data?.total).toBe(0);
  });

  it.each([
    'category=crypto',
    'result=maybe',
    'detail=template',
    'sort=title',
    'dir=up',
    'page=0',
    'page=1.5',
    'page=1234567',
    'size=10',
    `q=${'a'.repeat(HIP4_SEARCH_MAX_LENGTH + 1)}`,
    'deployer=no%20such',
    'deployer=a&deployer=b',
    'sort=delay&sort=delay',
    'status=live',
  ])('refuses ?%s with a 400', async (query) => {
    keepCopies();
    const { app } = loadApp();
    expect((await request(app).get(`/hip4/settled?${query}`)).status).toBe(400);
  });

  it('refuses a deployer neither the registry nor a result carries with a 404', async () => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/hip4/settled?deployer=nobody');
    expect([res.status, res.body.code]).toEqual([404, 'HIP4_DEPLOYER_UNKNOWN']);
  });

  it('answers 503 with Retry-After while there is neither a result nor a market list', async () => {
    keepCopies({ markets: false, store: false });
    const { app } = loadApp();
    const res = await request(app).get('/hip4/settled');
    expect([res.status, res.body.code, res.headers['retry-after']]).toEqual([503, 'HIP4_SETTLED_UNAVAILABLE', '5']);
    expect((await request(app).get('/hip4/settled?deployer=out')).status).toBe(503);
  });

  it('serves the results without a market list, and the markets without a store', async () => {
    keepCopies({ markets: false });
    const without = await tabOf(loadApp().app, '/hip4/settled');
    expect([without.table.data?.total, without.awaiting.status]).toEqual([896, 'unavailable']);
    keepCopies({ store: false });
    const empty = await tabOf(loadApp().app, '/hip4/settled');
    expect([empty.table.status, empty.table.reasons, empty.awaiting.status]).toEqual(['unavailable', [HIP4_REASON.SETTLEMENTS_NO_COPY], 'ok']);
  });

  it('says the tracker is off, and reads nothing of the store then', async () => {
    keepCopies();
    process.env.HIP4_SETTLEMENTS_ENABLED = 'false';
    const tab = await tabOf(loadApp().app, '/hip4/settled');
    expect([tab.glance.status, tab.glance.reasons, tab.table.data]).toEqual(['unavailable', [HIP4_REASON.SETTLEMENTS_OFF], null]);
  });

  it('answers 503 for the whole section switched off', async () => {
    keepCopies();
    process.env.HIP4_ENABLED = 'false';
    const res = await request(loadApp().app).get('/hip4/settled');
    expect([res.status, res.body.code]).toEqual([503, 'HIP4_DISABLED']);
  });
});
