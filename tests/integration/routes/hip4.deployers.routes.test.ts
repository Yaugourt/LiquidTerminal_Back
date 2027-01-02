/**
 * GET /hip4/deployers and GET /hip4/deployers/:venue through the real router and services. The only fakes: Redis (the
 * copies the markets loop and the spot poller keep), a `fetch` and an HTTP client that throw, a database that throws, and
 * the Hyperliquid client: they prove that a request starts no call to Hyperliquid or the data indexer and makes no query.
 * A name the registry does not know is refused before the contexts, the digest or any answer is touched. No database is
 * involved.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { hip4DeployerPageSchema } from '../../../src/contracts/hip4/deployer';
import { hip4DeployersSchema } from '../../../src/contracts/hip4/deployers';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { HIP4_DEPLOYER_NAME_MAX_LENGTH, HIP4_MARKETS_KEY, HIP4_MARKETS_STALE_AFTER_MS, HIP4_SPOT_RAW_AT_KEY, HIP4_SPOT_RAW_KEY } from '../../../src/constants/hip4';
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
const THREE_KEYS = new Set([HIP4_MARKETS_KEY, HIP4_SPOT_RAW_KEY, HIP4_SPOT_RAW_AT_KEY]);

function keepCopies(o: { markets?: boolean; contexts?: boolean; templates?: boolean; marketsAt?: number; delegations?: boolean } = {}): void {
  const { markets = true, contexts = true, templates = true, marketsAt = RECORDED_AT, delegations = true } = o;
  mockStore.clear();
  mockSets.length = 0;
  mockGets.length = 0;
  mockQueries.length = 0;
  if (markets) {
    const copy = recordedCopy({ at: marketsAt, withTemplates: templates });
    // A copy written before the delegations were read: the deployers carry no `delegations` key at all.
    const stored = delegations ? copy : { ...copy, deployers: copy.deployers.map(({ venue, address }) => ({ venue, address })) };
    mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(stored));
  }
  if (contexts) {
    mockStore.set(HIP4_SPOT_RAW_KEY, RECORDED_SPOT_RAW);
    mockStore.set(HIP4_SPOT_RAW_AT_KEY, String(RECORDED_SPOT_AT));
  }
}

function loadApp(): { app: express.Express; upstream: jest.Mock; kept: () => number } {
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
  const { Hip4DeployerService } = require('../../../src/services/hip4/hip4.deployer.service') as typeof import('../../../src/services/hip4/hip4.deployer.service');
  const app = express();
  app.use('/hip4', (require('../../../src/routes/hip4/hip4.routes') as typeof import('../../../src/routes/hip4/hip4.routes')).default);
  return { app, upstream, kept: () => (Hip4DeployerService.getInstance() as unknown as { held: Map<string, unknown> }).held.size };
}

beforeEach(() => {
  clock = RECORDED_AT;
  delete process.env.HIP4_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /hip4/deployers', () => {
  it('serves the blocks as the contract says, with the cache headers, and starts no upstream call and no query', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip4/deployers');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = hip4DeployersSchema.parse(res.body.data);
    for (const key of ['glance', 'table', 'shares', 'delegations'] as const) expect([key, data[key].status]).toEqual([key, 'ok']);
    expect(data.fees).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.FEES_NOT_BUILT] });
    expect(data.held).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP4_REASON.SETTLEMENTS_NOT_BUILT], data: null });
    expect(data.table.data?.rows.map((row) => [row.deployer, row.marketsOpen])).toEqual([['skew', 107], ['out', 80], ['fox', 14], ['txyz', 0], ['protocol', 5]]);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip4-deployers-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
    expect(mockSets).toEqual([]);
    expect(new Set(mockGets)).toEqual(THREE_KEYS);
  });

  it('answers 304 to a client that holds the ETag, a new answer once the loop renews its copy, and a new ETag again when the statuses change', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip4/deployers');
    const again = await request(app).get('/hip4/deployers').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    clock += 60_000;
    mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(recordedCopy({ at: clock })));
    mockStore.set(HIP4_SPOT_RAW_AT_KEY, String(clock - 5_000));
    clock += 30_000;
    const rebuilt = await request(app).get('/hip4/deployers').set('If-None-Match', first.headers.etag);
    expect(rebuilt.status).toBe(200);
    expect(JSON.parse(rebuilt.text).data.glance.data).toEqual(JSON.parse(first.text).data.glance.data);
    clock += 20 * 60_000;
    const later = await request(app).get('/hip4/deployers').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
  });

  it('says `stale` when the copy is old, with the reason, and still serves the deployers it holds', async () => {
    keepCopies({ marketsAt: RECORDED_AT - HIP4_MARKETS_STALE_AFTER_MS - 1 });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip4/deployers');
    expect(res.status).toBe(200);
    const data = hip4DeployersSchema.parse(res.body.data);
    expect(data.table).toMatchObject({ status: 'stale', reasons: expect.arrayContaining([HIP4_REASON.MARKETS_STALE]) });
    expect(data.table.data?.rows[1]).toMatchObject({ deployer: 'out', marketsOpen: 80 });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('degrades a missing contexts copy: 200, partial with the reason, contracts and collateral null, the counts kept', async () => {
    keepCopies({ contexts: false });
    const res = await request(loadApp().app).get('/hip4/deployers');
    expect(res.status).toBe(200);
    const data = hip4DeployersSchema.parse(res.body.data);
    expect(data.table).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.CONTEXTS_NO_COPY] });
    expect(data.table.data?.rows.map((row) => [row.contracts24h, row.collateralUsdc])).toEqual(Array(5).fill([null, null]));
    expect(data.table.data?.rows[3].marketsOpen).toBe(0);
  });

  it('degrades a copy written before the delegations were read: 200, the matrix unavailable with the reason, the counts kept', async () => {
    keepCopies({ delegations: false });
    const res = await request(loadApp().app).get('/hip4/deployers');
    expect(res.status).toBe(200);
    const data = hip4DeployersSchema.parse(res.body.data);
    expect(data.delegations).toMatchObject({ status: 'unavailable', reasons: [HIP4_REASON.DELEGATIONS_NOT_IN_COPY], data: null });
    expect(data.table).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.DELEGATIONS_NOT_IN_COPY] });
    expect(data.table.data?.rows[1]).toMatchObject({ deployer: 'out', marketsOpen: 80, delegates: null });
  });

  it('is 503 with Retry-After when the loop has written no copy, and nothing was fetched', async () => {
    keepCopies({ markets: false });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip4/deployers');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'HIP4_DEPLOYERS_UNAVAILABLE' });
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
  });

  it('survives a copy in Redis that is not what the loop writes: 503, no crash', async () => {
    keepCopies({ markets: false });
    mockStore.set(HIP4_MARKETS_KEY, '{"readAt": 12}');
    expect((await request(loadApp().app).get('/hip4/deployers')).status).toBe(503);
  });

  it('ignores a query string: the tab is the same for every client, so the answer and its ETag are too', async () => {
    keepCopies();
    const { app } = loadApp();
    const plain = await request(app).get('/hip4/deployers');
    const withQuery = await request(app).get('/hip4/deployers?limit=5&deployer=out');
    expect(withQuery.status).toBe(200);
    expect(withQuery.headers.etag).toBe(plain.headers.etag);
    expect(withQuery.text).toBe(plain.text);
  });
});

describe('GET /hip4/deployers/:venue', () => {
  it('serves a registry entry as the contract says, with the cache headers, and starts no upstream call and no query', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip4/deployers/out');
    expect(res.status).toBe(200);
    const data = hip4DeployerPageSchema.parse(res.body.data);
    expect(data.deployer).toBe('out');
    for (const key of ['head', 'markets', 'delegations'] as const) expect([key, data[key].status]).toEqual([key, 'ok']);
    expect(data.fees).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.FEES_NOT_BUILT] });
    expect(data.settlements).toMatchObject({ status: 'unavailable', reasons: [HIP4_REASON.SETTLEMENTS_NOT_BUILT] });
    expect(data.head.data).toMatchObject({ marketsOpen: 80, contracts24h: 12_943_720, collateralUsdc: 1_168_799, address: '0x0c46eb73fae2816f219fcf11f50d6d3c59b5819e' });
    expect(data.markets.data).toMatchObject({ total: 80, bound: 300 });
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip4-deployer-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
    expect(mockSets).toEqual([]);
    expect(new Set(mockGets)).toEqual(THREE_KEYS);
  });

  it('answers the registry entry with no market (txyz) 200 with real zeros, and `protocol` 200 with a null address and its reason', async () => {
    keepCopies();
    const { app } = loadApp();
    const txyz = hip4DeployerPageSchema.parse((await request(app).get('/hip4/deployers/txyz')).body.data);
    expect(txyz.head.data).toMatchObject({ marketsOpen: 0, contracts24h: 0, collateralUsdc: 0, delegates: 2 });
    expect(txyz.markets.data).toMatchObject({ total: 0, rows: [] });
    const res = await request(app).get('/hip4/deployers/protocol');
    expect(res.status).toBe(200);
    const protocol = hip4DeployerPageSchema.parse(res.body.data);
    expect(protocol.head.data).toMatchObject({ address: null, inRegistry: false, marketsOpen: 5 });
    expect(protocol.head.data?.nullBecause.address).toBe(HIP4_REASON.NOT_A_REGISTRY_ENTRY);
    expect(protocol.delegations).toMatchObject({ status: 'unavailable', reasons: [HIP4_REASON.NOT_A_REGISTRY_ENTRY] });
  });

  it('matches the name in any case and answers in the registry\'s spelling, with the same ETag', async () => {
    keepCopies();
    const { app } = loadApp();
    const lower = await request(app).get('/hip4/deployers/out');
    for (const name of ['OUT', 'Out', 'oUt', '%20out%20']) {
      const res = await request(app).get(`/hip4/deployers/${name}`);
      expect([name, res.status, res.body.data?.deployer]).toEqual([name, 200, 'out']);
      expect(res.headers.etag).toBe(lower.headers.etag);
      expect(res.text).toBe(lower.text);
    }
    expect((await request(app).get('/hip4/deployers/PROTOCOL')).body.data.deployer).toBe('protocol');
  });

  it('is 404 for a name that is neither an entry nor `protocol`, before the contexts, the digest or any answer is touched, and keeps nothing for it', async () => {
    keepCopies();
    const { app, upstream, kept } = loadApp();
    for (const name of ['nope', 'outt', 'ou', 'xyz', 'a'.repeat(HIP4_DEPLOYER_NAME_MAX_LENGTH)]) {
      const res = await request(app).get(`/hip4/deployers/${name}`);
      expect([name, res.status, res.body.code]).toEqual([name, 404, 'HIP4_DEPLOYER_UNKNOWN']);
    }
    // Only the registry (the market list copy) was read: no contexts, so no digest was built for any of them.
    expect(new Set(mockGets)).toEqual(new Set([HIP4_MARKETS_KEY]));
    expect(kept()).toBe(0);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
    // After a thousand invented names the answers kept are the registry's, nothing more.
    for (let index = 0; index < 1000; index += 1) await request(app).get(`/hip4/deployers/invented${index}`);
    for (const name of ['skew', 'out', 'fox', 'txyz', 'protocol', 'OUT', 'Skew']) await request(app).get(`/hip4/deployers/${name}`);
    expect(kept()).toBe(5);
  }, 30_000);

  it('refuses a name that is too long or has other characters (400) before anything is read, and never reaches the registry', async () => {
    keepCopies();
    const { app, upstream, kept } = loadApp();
    const refused = ['0x0c46eb73fae2816f219fcf11f50d6d3c59b5819e', 'a'.repeat(HIP4_DEPLOYER_NAME_MAX_LENGTH + 1), 'a'.repeat(5000), 'out.json', 'ou%2Ft', 'o%00ut', '%3Cimg%3E', 'out%20skew'];
    for (const name of refused) {
      const res = await request(app).get(`/hip4/deployers/${name}`);
      expect([name, res.status]).toEqual([name, 400]);
    }
    expect(mockGets).toEqual([]);
    expect(kept()).toBe(0);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers 304 to a client that holds the ETag, and a new answer when the loop renews its copy', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip4/deployers/skew');
    const again = await request(app).get('/hip4/deployers/SKEW').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    clock += 60_000;
    mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(recordedCopy({ at: clock })));
    clock += 30_000;
    const rebuilt = await request(app).get('/hip4/deployers/skew').set('If-None-Match', first.headers.etag);
    expect(rebuilt.status).toBe(200);
    expect(JSON.parse(rebuilt.text).data.head.data).toEqual(JSON.parse(first.text).data.head.data);
  });

  it('is 503 (not 404) with Retry-After when the loop has written no copy: without the registry it cannot say the name does not exist', async () => {
    keepCopies({ markets: false });
    const { app, upstream } = loadApp();
    for (const name of ['out', 'nope']) {
      const res = await request(app).get(`/hip4/deployers/${name}`);
      expect([name, res.status, res.headers['retry-after'], res.body.code]).toEqual([name, 503, '5', 'HIP4_DEPLOYER_UNAVAILABLE']);
    }
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
  });

  it('degrades like the tab: stale copy, missing contexts, copy without delegations', async () => {
    keepCopies({ marketsAt: RECORDED_AT - HIP4_MARKETS_STALE_AFTER_MS - 1 });
    const stale = hip4DeployerPageSchema.parse((await request(loadApp().app).get('/hip4/deployers/out')).body.data);
    expect(stale.head).toMatchObject({ status: 'stale', reasons: expect.arrayContaining([HIP4_REASON.MARKETS_STALE]) });
    expect(stale.head.data?.marketsOpen).toBe(80);

    keepCopies({ contexts: false });
    const noContexts = hip4DeployerPageSchema.parse((await request(loadApp().app).get('/hip4/deployers/out')).body.data);
    expect(noContexts.head).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.CONTEXTS_NO_COPY] });
    expect(noContexts.head.data).toMatchObject({ contracts24h: null, collateralUsdc: null, marketsOpen: 80 });

    keepCopies({ delegations: false });
    const old = hip4DeployerPageSchema.parse((await request(loadApp().app).get('/hip4/deployers/out')).body.data);
    expect(old.delegations).toMatchObject({ status: 'unavailable', reasons: [HIP4_REASON.DELEGATIONS_NOT_IN_COPY] });
    expect(old.head).toMatchObject({ status: 'partial', reasons: [HIP4_REASON.DELEGATIONS_NOT_IN_COPY] });
  });

  it('ignores a query string', async () => {
    keepCopies();
    const { app } = loadApp();
    const plain = await request(app).get('/hip4/deployers/out');
    const withQuery = await request(app).get('/hip4/deployers/out?limit=5&sort=collateral');
    expect(withQuery.status).toBe(200);
    expect(withQuery.text).toBe(plain.text);
  });
});

describe('the section switch', () => {
  it('is 503 HIP4_DISABLED for both routes while HIP4_ENABLED=false, before anything is read', async () => {
    keepCopies();
    process.env.HIP4_ENABLED = 'false';
    const { app, upstream } = loadApp();
    for (const path of ['/hip4/deployers', '/hip4/deployers/out', '/hip4/deployers/nope']) {
      const res = await request(app).get(path);
      expect([path, res.status, res.body.code]).toEqual([path, 503, 'HIP4_DISABLED']);
    }
    expect(upstream).not.toHaveBeenCalled();
    expect(mockGets).toEqual([]);
  });
});
