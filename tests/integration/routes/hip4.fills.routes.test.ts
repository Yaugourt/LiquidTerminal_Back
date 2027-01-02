/**
 * `GET /hip4/fills` and the price on the deployer page, through the real router, services and live-fills feed. The
 * fakes: Redis (the copies the loops keep), the socket client of the feed, and a `fetch`, a shared HTTP client, a HIP-4
 * client and a database that all throw: a request starts no upstream call and no query. The feed's own upstream calls
 * are switched off here or made through its fake (they have their own tests).
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { hip4DeployerPageSchema } from '../../../src/contracts/hip4/deployer';
import { hip4FillsSchema } from '../../../src/contracts/hip4/fills';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { HIP4_MARKETS_KEY, HIP4_SPOT_RAW_AT_KEY, HIP4_SPOT_RAW_KEY } from '../../../src/constants/hip4';
import { RECORDED_AT, RECORDED_SPOT_AT, RECORDED_SPOT_RAW, recordedCopy, recordedDigest } from '../../fixtures/hip4/recorded';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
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
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async () => {},
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    isHealthy: () => true,
    getClient: () => ({ get: async (key: string) => mockStore.get(key) ?? null, set: async () => 'OK' }),
  },
}));

const mockFillCbs: Array<(fills: unknown[]) => void> = [];
jest.mock('../../../src/clients/hypedexer/websocket/live-data.ws.client', () => ({
  HypeDexerLiveDataWSClient: {
    getInstance: () => ({
      start: () => {},
      stop: () => {},
      onFill: (callback: (fills: unknown[]) => void) => {
        mockFillCbs.push(callback);
        return () => {};
      },
      onConnectionChange: () => () => {},
      getConnection: () => ({ connected: true, at: 0 }),
    }),
  },
}));

let clock = RECORDED_AT;
/** The named outcome of `out` with the most contracts of its question: the one a price of that market is read from. */
const digest = recordedDigest();
const [leadId, lead] = [...digest.outcomeInfo]
  .filter(([id, info]) => info.kind === 'question' && !info.fallback && digest.deployerByOutcome.get(id) === 'out')
  .sort((a, b) => (b[1].contracts24h ?? 0) - (a[1].contracts24h ?? 0))[0];

function loadApp(): { app: express.Express; upstream: jest.Mock; feed: { start(): void; stop(): void } } {
  jest.resetModules();
  mockFillCbs.length = 0;
  const upstream = jest.fn(() => {
    throw new Error('an upstream was called');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream);
  jest.spyOn(BaseApiService.prototype, 'get').mockImplementation(upstream);
  const { HypeDexerHip4Client } = require('../../../src/clients/hypedexer/rest/hip4/hip4.client') as typeof import('../../../src/clients/hypedexer/rest/hip4/hip4.client');
  jest.spyOn(HypeDexerHip4Client.prototype, 'getFills').mockImplementation(upstream);
  const { Hip4FillsFeedService } = require('../../../src/services/hip4/hip4.fills-feed.service') as typeof import('../../../src/services/hip4/hip4.fills-feed.service');
  const app = express();
  app.use('/hip4', (require('../../../src/routes/hip4/hip4.routes') as typeof import('../../../src/routes/hip4/hip4.routes')).default);
  return { app, upstream, feed: Hip4FillsFeedService.getInstance() };
}

const liveFill = (coin: string, tid: number) => ({ source: 'perp', oid: tid, tid, wallet: '0xaaa', coin, px: 0.25, sz: 8, notionalUsd: 2, side: 'B', time: RECORDED_AT, hash: '0xh', dir: 'Buy', fee: 0.01, feeToken: 'USDC' });
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** The app with the feed started on the fake socket and two fills of the lead outcome received. */
async function running(): Promise<ReturnType<typeof loadApp>> {
  const loaded = loadApp();
  loaded.feed.start();
  await settle();
  // The gap-fill after the connection is the one call the feed tried: the client refused it.
  loaded.upstream.mockClear();
  mockFillCbs.forEach((callback) => callback([liveFill(`#${leadId * 10}`, 1), liveFill(`#${leadId * 10 + 1}`, 2)]));
  return loaded;
}

beforeEach(() => {
  clock = RECORDED_AT;
  process.env.HIP4_LAST_TRADE_SEED_ENABLED = 'false';
  delete process.env.HIP4_ENABLED;
  delete process.env.HIP4_FILLS_FEED_ENABLED;
  mockStore.clear();
  mockQueries.length = 0;
  mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(recordedCopy()));
  mockStore.set(HIP4_SPOT_RAW_KEY, RECORDED_SPOT_RAW);
  mockStore.set(HIP4_SPOT_RAW_AT_KEY, String(RECORDED_SPOT_AT));
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  delete process.env.HIP4_LAST_TRADE_SEED_ENABLED;
  jest.restoreAllMocks();
});

describe('GET /hip4/fills', () => {
  it('serves the lines as the contract says, with the cache headers, then 304, with no upstream call and no query', async () => {
    const { app, upstream, feed } = await running();
    const res = await request(app).get('/hip4/fills');
    expect(res.status).toBe(200);
    const data = hip4FillsSchema.parse(res.body.data);
    expect(data.filters).toEqual({ market: null, deployer: null, min: 0, kind: 'trade', limit: 50 });
    expect(data.fills).toMatchObject({ status: 'ok', source: ['hypedexer'], reasons: [], data: { source: 'stream' } });
    expect(data.fills.data?.rows.map((row) => [row.tid, row.deployer, row.market?.id])).toEqual([[2, 'out', lead.marketId], [1, 'out', lead.marketId]]);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip4-fills-[0-9a-f]{16}"$/);
    const again = await request(app).get('/hip4/fills').set('If-None-Match', res.headers.etag);
    expect(again.status).toBe(304);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
    feed.stop();
  });

  it('takes its filters and resolves them in any case of the deployer', async () => {
    const { app, feed } = await running();
    const res = await request(app).get(`/hip4/fills?market=outcome:${leadId}&deployer=OUT&min=1.5&kind=all&limit=1`);
    expect(res.status).toBe(200);
    expect(res.body.data.filters).toEqual({ market: { kind: 'question', id: lead.marketId }, deployer: 'out', min: 1.5, kind: 'all', limit: 1 });
    expect(res.body.data.fills.data.rows).toHaveLength(1);
    feed.stop();
  });

  it.each(['limit=0', 'limit=51', 'limit=a', 'min=-1', 'min=1e9', 'kind=merge', 'market=12', 'market=event:1', 'market=question:-1', 'deployer=a%20b', 'deployer=out&deployer=skew', `deployer=${'x'.repeat(33)}`])(
    'refuses `%s` before anything is read',
    async (query) => {
      const { app, upstream } = loadApp();
      const res = await request(app).get(`/hip4/fills?${query}`);
      expect(res.status).toBe(400);
      expect(upstream).not.toHaveBeenCalled();
    }
  );

  it('answers 404 for a market or a deployer the market list does not know', async () => {
    const { app, feed } = await running();
    expect((await request(app).get('/hip4/fills?market=question:999999999')).body).toMatchObject({ success: false, code: 'HIP4_MARKET_UNKNOWN' });
    const res = await request(app).get('/hip4/fills?deployer=nobody');
    expect([res.status, res.body.code]).toEqual([404, 'HIP4_DEPLOYER_UNKNOWN']);
    feed.stop();
  });

  it('is 503 with Retry-After and the reason when the feed is off, 503 `HIP4_DISABLED` when the section is', async () => {
    process.env.HIP4_FILLS_FEED_ENABLED = 'false';
    const off = loadApp();
    off.feed.start();
    const res = await request(off.app).get('/hip4/fills');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ code: 'HIP4_FILLS_UNAVAILABLE', reasons: [HIP4_REASON.FILLS_FEED_OFF] });
    process.env.HIP4_ENABLED = 'false';
    expect((await request(off.app).get('/hip4/fills')).body.code).toBe('HIP4_DISABLED');
    expect(off.upstream).not.toHaveBeenCalled();
  });
});

describe('the price on the page of a deployer', () => {
  const priceOf = (body: { data: unknown }) => hip4DeployerPageSchema.parse(body.data).markets.data?.rows.find((row) => row.kind === 'question' && row.id === lead.marketId)?.price;

  it('is the last trade of the lead outcome, its No side read as 1 minus its price', async () => {
    const { app, upstream, feed } = await running();
    const res = await request(app).get('/hip4/deployers/out');
    expect(priceOf(res.body)).toEqual({ value: 0.25, kind: 'last', at: RECORDED_AT, outcomeId: leadId, outcomeName: lead.name, complement: false, reason: null });
    mockFillCbs.forEach((callback) => callback([{ ...liveFill(`#${leadId * 10 + 1}`, 3), px: 0.6, time: RECORDED_AT + 1 }]));
    clock += 10_000;
    expect(priceOf((await request(app).get('/hip4/deployers/out')).body)).toMatchObject({ value: 0.4, at: RECORDED_AT + 1, complement: true });
    expect(upstream).not.toHaveBeenCalled();
    feed.stop();
  });

  it('is a null with its reason when no trade was seen, or the feed is off', async () => {
    const { app } = loadApp();
    expect(priceOf((await request(app).get('/hip4/deployers/out')).body)).toMatchObject({ value: null, kind: null, at: null, reason: HIP4_REASON.FILLS_FEED_OFF });
    const on = loadApp();
    on.feed.start();
    await settle();
    expect(priceOf((await request(on.app).get('/hip4/deployers/out')).body)).toMatchObject({ value: null, reason: HIP4_REASON.NO_TRADE_SEEN });
    on.feed.stop();
  });
});
