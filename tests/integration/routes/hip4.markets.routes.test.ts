/**
 * GET /hip4/markets through the real router and services. The only fakes: Redis (the copies the markets loop and the spot
 * poller keep), a `fetch` and an HTTP client that throw, a database that throws, the Hyperliquid client and the last
 * trades: they prove that a request starts no call to Hyperliquid or the data indexer and makes no query. No database is
 * involved.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { hip4DeployerPageSchema } from '../../../src/contracts/hip4/deployer';
import { hip4MarketsTabSchema, type Hip4MarketsRow } from '../../../src/contracts/hip4/markets-tab';
import { hip4OverviewSchema } from '../../../src/contracts/hip4/overview';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { HIP4_MARKETS_KEY, HIP4_MARKETS_STALE_AFTER_MS, HIP4_SEARCH_MAX_LENGTH, HIP4_SPOT_RAW_AT_KEY, HIP4_SPOT_RAW_KEY } from '../../../src/constants/hip4';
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

function keepCopies(o: { markets?: boolean; contexts?: boolean; marketsAt?: number } = {}): void {
  const { markets = true, contexts = true, marketsAt = RECORDED_AT } = o;
  mockStore.clear();
  mockSets.length = 0;
  mockGets.length = 0;
  mockQueries.length = 0;
  if (markets) mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(recordedCopy({ at: marketsAt })));
  if (contexts) {
    mockStore.set(HIP4_SPOT_RAW_KEY, RECORDED_SPOT_RAW);
    mockStore.set(HIP4_SPOT_RAW_AT_KEY, String(RECORDED_SPOT_AT));
  }
}

/** The app with fresh services. Every side coin with an even outcome number has traded at 0.3 on its Yes side. */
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
  const { Hip4FillsFeedService } = require('../../../src/services/hip4/hip4.fills-feed.service') as typeof import('../../../src/services/hip4/hip4.fills-feed.service');
  jest.spyOn(Hip4FillsFeedService.prototype, 'isOn').mockReturnValue(true);
  jest.spyOn(Hip4FillsFeedService.prototype, 'lastTrade').mockImplementation((coin) => (/[02468]0$/.test(coin) ? { px: 0.3, sz: 10, time: RECORDED_AT - 1_000, side: 'B' } : null));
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

async function tabOf(app: express.Express, path: string) {
  const res = await request(app).get(path);
  expect([path, res.status]).toEqual([path, 200]);
  return hip4MarketsTabSchema.parse(res.body.data);
}

describe('GET /hip4/markets', () => {
  it('serves the blocks as the contract says, with the cache headers, and starts no upstream call, query or write', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip4/markets');
    expect(res.status).toBe(200);
    const data = hip4MarketsTabSchema.parse(res.body.data);
    for (const name of ['glance', 'schedule', 'awaiting', 'table'] as const) expect([name, data[name].status]).toEqual([name, 'ok']);
    expect(data.quotes.reasons).toEqual([HIP4_REASON.BOOKS_NOT_BUILT]);
    expect(data.filters).toEqual({ category: null, deployer: null, status: null, closes: null, q: null });
    expect(data.table.data).toMatchObject({ page: 1, size: 25, sort: 'contracts', dir: 'desc' });
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip4-markets-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
    expect(mockSets).toEqual([]);
    expect(new Set(mockGets)).toEqual(new Set([HIP4_MARKETS_KEY, HIP4_SPOT_RAW_KEY, HIP4_SPOT_RAW_AT_KEY]));
  });

  it('answers 304 to a client that holds the ETag, and a new ETag when the filters or the figures change', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip4/markets');
    clock += 30_000;
    const again = await request(app).get('/hip4/markets').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    const other = await request(app).get('/hip4/markets?page=2').set('If-None-Match', first.headers.etag);
    expect(other.status).toBe(200);
    clock += 20 * 60_000;
    const later = await request(app).get('/hip4/markets').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
  });

  it('applies the filters, the search and the sort, the deployer in any case', async () => {
    keepCopies();
    const { app } = loadApp();
    const data = await tabOf(app, '/hip4/markets?deployer=SKEW&category=sports&status=live&closes=7d&sort=closes&dir=desc&size=100&page=1');
    expect(data.filters).toEqual({ category: 'sports', deployer: 'skew', status: 'live', closes: '7d', q: null });
    expect(data.table.data).toMatchObject({ size: 100, sort: 'closes', dir: 'desc' });
    const search = await tabOf(app, `/hip4/markets?q=${encodeURIComponent('  btc ')}`);
    expect(search.filters.q).toBe('btc');
    expect(search.table.data!.rows.every((row) => row.title.toLowerCase().includes('btc'))).toBe(true);
    expect((await tabOf(app, `/hip4/markets?q=${'x'.repeat(HIP4_SEARCH_MAX_LENGTH)}`)).table.data).toMatchObject({ total: 0, rows: [] });
    expect((await tabOf(app, '/hip4/markets?q=')).filters.q).toBeNull();
  });

  it.each([
    'sort=spread',
    'sort=change',
    'priced=true',
    'venue=skew',
    'category=music',
    'category=sports&category=price',
    'status=settled',
    'closes=2d',
    'dir=up',
    'page=0',
    'page=1.5',
    'size=30',
    'size=',
    'deployer=',
    'deployer=a%20b',
    'sort[]=title',
    `q=${'x'.repeat(HIP4_SEARCH_MAX_LENGTH + 1)}`,
    'q=a&q=b',
  ])('refuses %s with a 400, before anything is read', async (query) => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get(`/hip4/markets?${query}`);
    expect([query, res.status]).toEqual([query, 400]);
    expect(mockGets).toEqual([]);
  });

  it('answers 404 to a deployer the registry does not list, having read nothing but the registry', async () => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/hip4/markets?deployer=nope');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('HIP4_DEPLOYER_UNKNOWN');
    expect(new Set(mockGets)).toEqual(new Set([HIP4_MARKETS_KEY]));
    expect((await tabOf(app, '/hip4/markets?deployer=txyz')).table.data).toMatchObject({ total: 0, rows: [] });
  });

  it('answers 503 with Retry-After without a market list, `stale` with an old one, `partial` without the contexts', async () => {
    keepCopies({ markets: false });
    let { app } = loadApp();
    for (const path of ['/hip4/markets', '/hip4/markets?deployer=out']) {
      const res = await request(app).get(path);
      expect([res.status, res.body.code, res.headers['retry-after']]).toEqual([503, 'HIP4_MARKETS_UNAVAILABLE', '5']);
    }
    keepCopies({ marketsAt: RECORDED_AT - HIP4_MARKETS_STALE_AFTER_MS - 1 });
    ({ app } = loadApp());
    expect((await tabOf(app, '/hip4/markets')).table).toMatchObject({ status: 'stale', reasons: expect.arrayContaining([HIP4_REASON.MARKETS_STALE]) });
    keepCopies({ contexts: false });
    ({ app } = loadApp());
    expect((await tabOf(app, '/hip4/markets')).glance).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.CONTEXTS_NO_COPY] });
  });

  it('is off with the section', async () => {
    keepCopies();
    process.env.HIP4_ENABLED = 'false';
    const { app } = loadApp();
    const res = await request(app).get('/hip4/markets');
    expect([res.status, res.body.code]).toEqual([503, 'HIP4_DISABLED']);
    expect(mockGets).toEqual([]);
  });

  it('shows a market with the figures the Overview and its deployer page show', async () => {
    keepCopies();
    const { app } = loadApp();
    const listed = new Map<string, Hip4MarketsRow>();
    for (let page = 1; listed.size < (await tabOf(app, '/hip4/markets')).table.data!.total; page += 1) {
      for (const row of (await tabOf(app, `/hip4/markets?size=100&page=${page}`)).table.data!.rows) listed.set(`${row.kind}:${row.id}`, row);
    }
    /** A list row as the other pages write it: without the sum, and without the price for the Overview, which shows none. */
    const shared = (key: string) => {
      const { sum: _sum, ...row } = listed.get(key)!;
      return row;
    };

    const overview = hip4OverviewSchema.parse((await request(app).get('/hip4/overview')).body.data);
    const shown = [...overview.mostTraded.data!.byContracts, ...overview.mostTraded.data!.byCollateral, ...overview.closingSoon.data!.rows];
    expect(shown.length).toBeGreaterThan(20);
    for (const row of shown) {
      const { price: _price, ...mine } = shared(`${row.kind}:${row.id}`);
      expect(mine).toEqual(row);
    }
    let priced = 0;
    for (const venue of ['skew', 'out', 'fox', 'protocol']) {
      const page = hip4DeployerPageSchema.parse((await request(app).get(`/hip4/deployers/${venue}`)).body.data);
      for (const row of page.markets.data!.rows) {
        expect(shared(`${row.kind}:${row.id}`)).toEqual(row);
        if (row.price.value !== null) priced += 1;
      }
    }
    expect(priced).toBeGreaterThan(0);
  });
});
