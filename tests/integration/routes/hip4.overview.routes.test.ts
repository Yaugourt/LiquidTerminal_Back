/**
 * GET /hip4/overview through the real route and services. The only fakes: Redis (the copies the markets loop and the
 * spot poller keep), a `fetch` and an HTTP client that throw, a database that throws, and the weight gate: they prove
 * that a request starts no call to Hyperliquid or the data indexer and makes no query. No database is involved.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { hip4OverviewSchema } from '../../../src/contracts/hip4/overview';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { HIP4_MARKETS_KEY, HIP4_MARKETS_STALE_AFTER_MS, HIP4_SPOT_RAW_AT_KEY, HIP4_SPOT_RAW_KEY } from '../../../src/constants/hip4';
import { RECORDED_AT, RECORDED_SPOT_AT, RECORDED_SPOT_RAW, recordedCopy } from '../../fixtures/hip4/recorded';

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
const mockSets: string[] = [];
const mockGets: string[] = [];
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => {
      mockGets.push(key);
      return mockStore.get(key) ?? null;
    },
    set: async (key: string) => {
      mockSets.push(key);
    },
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    isHealthy: () => true,
    getClient: () => ({ get: async (key: string) => mockStore.get(key) ?? null }),
  },
}));

let clock = RECORDED_AT;

function keepCopies(o: { markets?: boolean; contexts?: boolean; templates?: boolean; marketsAt?: number } = {}): void {
  const { markets = true, contexts = true, templates = true, marketsAt = RECORDED_AT } = o;
  mockStore.clear();
  mockSets.length = 0;
  mockGets.length = 0;
  mockQueries.length = 0;
  if (markets) mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(recordedCopy({ at: marketsAt, withTemplates: templates })));
  if (contexts) {
    mockStore.set(HIP4_SPOT_RAW_KEY, RECORDED_SPOT_RAW);
    mockStore.set(HIP4_SPOT_RAW_AT_KEY, String(RECORDED_SPOT_AT));
  }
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
  jest.spyOn(HyperliquidOutcomeClient.prototype, 'outcomeMeta').mockImplementation(upstream);
  jest.spyOn(HyperliquidOutcomeClient.prototype, 'outcomeTemplates').mockImplementation(upstream);
  const app = express();
  app.use('/hip4', (require('../../../src/routes/hip4/hip4.routes') as typeof import('../../../src/routes/hip4/hip4.routes')).default);
  return { app, upstream };
}

beforeEach(() => {
  clock = RECORDED_AT;
  delete process.env.HIP4_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /hip4/overview', () => {
  it('serves the blocks as the contract says, with the cache headers, and starts no upstream call and no query', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip4/overview');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = hip4OverviewSchema.parse(res.body.data);
    for (const key of ['glance', 'mostTraded', 'byCategory', 'byDeployer', 'closingSoon'] as const) expect([key, data[key].status]).toEqual([key, 'ok']);
    for (const [key, reason] of [['activity', HIP4_REASON.ACTIVITY_NOT_BUILT], ['moves', HIP4_REASON.MOVES_NOT_BUILT], ['latestSettled', HIP4_REASON.LATEST_SETTLED_NOT_BUILT]] as const) {
      expect(data[key]).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [reason], data: null });
    }
    expect(data.glance.data).toMatchObject({ marketsOpen: { total: 206, questions: 36, isolated: 170 }, outcomesOpen: 328, contracts24h: 12_958_299, collateralUsdc: { value: 1_198_144, method: 'ours' } });
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip4-overview-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
    expect(mockSets).toEqual([]);
    // The only things a request reads are the three copies.
    expect(new Set(mockGets)).toEqual(new Set([HIP4_MARKETS_KEY, HIP4_SPOT_RAW_KEY, HIP4_SPOT_RAW_AT_KEY]));
  });

  it('answers 304 to a client that holds the ETag, a new answer once the loop renews its copy (the read time is in the body), and a new ETag again when the statuses change', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip4/overview');
    const again = await request(app).get('/hip4/overview').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    // The loop wrote the same list a minute later and the poller its contexts: the figures are the same but their read times moved, so the tag did.
    clock += 60_000;
    mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(recordedCopy({ at: clock })));
    mockStore.set(HIP4_SPOT_RAW_AT_KEY, String(clock - 5_000));
    clock += 30_000;
    const rebuilt = await request(app).get('/hip4/overview').set('If-None-Match', first.headers.etag);
    expect(rebuilt.status).toBe(200);
    expect(JSON.parse(rebuilt.text).data.glance.data).toEqual(JSON.parse(first.text).data.glance.data);
    // Ten minutes later the copies are stale: the statuses changed, so did the ETag.
    clock += 20 * 60_000;
    const later = await request(app).get('/hip4/overview').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
  });

  it('says `stale` when the copy is old, with the reason, and still serves the markets it holds', async () => {
    keepCopies({ marketsAt: RECORDED_AT - HIP4_MARKETS_STALE_AFTER_MS - 1 });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip4/overview');
    expect(res.status).toBe(200);
    const data = hip4OverviewSchema.parse(res.body.data);
    expect(data.glance.status).toBe('stale');
    expect(data.glance.reasons).toContain(HIP4_REASON.MARKETS_STALE);
    expect(data.glance.data?.marketsOpen.total).toBe(206);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('degrades a missing contexts copy: 200, the blocks partial with the reason, the contracts null and the contracts sort unavailable', async () => {
    keepCopies({ contexts: false });
    const res = await request(loadApp().app).get('/hip4/overview');
    expect(res.status).toBe(200);
    const data = hip4OverviewSchema.parse(res.body.data);
    expect(data.glance).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.CONTEXTS_NO_COPY] });
    expect(data.glance.data?.contracts24h).toBeNull();
    expect(data.mostTraded).toMatchObject({ status: 'unavailable', data: null });
    expect(data.byDeployer.status).toBe('partial');
  });

  it('degrades a missing registry: 200, the blocks partial with the reason', async () => {
    keepCopies({ templates: false });
    const res = await request(loadApp().app).get('/hip4/overview');
    const data = hip4OverviewSchema.parse(res.body.data);
    expect(data.glance).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.TEMPLATES_NO_COPY] });
  });

  it('is 503 with Retry-After when the loop has written no copy, and nothing was fetched', async () => {
    keepCopies({ markets: false });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip4/overview');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'HIP4_OVERVIEW_UNAVAILABLE' });
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
  });

  it('is 503 HIP4_DISABLED for every path while HIP4_ENABLED=false, before anything is read', async () => {
    keepCopies();
    process.env.HIP4_ENABLED = 'false';
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip4/overview');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, code: 'HIP4_DISABLED' });
    expect((await request(app).get('/hip4/anything')).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockGets).toEqual([]);
  });

  it('ignores a query string: the page is the same for every client, so the answer and its ETag are too', async () => {
    keepCopies();
    const { app } = loadApp();
    const plain = await request(app).get('/hip4/overview');
    const withQuery = await request(app).get('/hip4/overview?limit=5&deployer=out');
    expect(withQuery.status).toBe(200);
    expect(withQuery.headers.etag).toBe(plain.headers.etag);
    expect(withQuery.text).toBe(plain.text);
  });

  it('survives a copy in Redis that is not what the loop writes: 503, no crash', async () => {
    keepCopies({ markets: false });
    mockStore.set(HIP4_MARKETS_KEY, '{"readAt": 12}');
    const res = await request(loadApp().app).get('/hip4/overview');
    expect(res.status).toBe(503);
  });
});
