/**
 * GET /hip3/auctions through the real route and services. The only fakes: Redis (the copies the two loops keep) and
 * upstream spies that throw, which prove that a request never calls Hyperliquid, never calls the data indexer, never
 * writes, and never starts a loop. No database is involved.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { HIP3_AUCTION_KEY, HIP3_AUCTION_STALE_AFTER_MS, HIP3_REGISTRATIONS_KEY } from '../../../src/constants/hip3';
import { hip3AuctionsSchema } from '../../../src/contracts/hip3/auctions';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { RECORDED_STATE_AT, consistentAuctionCopy } from '../../fixtures/hip3/auction-inputs';
import { RECORDED_FEED_AT, recordedCopy } from '../../fixtures/hip3/registrations-inputs';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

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

/** A minute after the registrations digest and the auction state were read. */
const NOW = Math.max(RECORDED_FEED_AT, RECORDED_STATE_AT) + 60_000;
let clock = NOW;

/** The two copies the loops keep, each unless told otherwise. */
function keepCopies(o: { auction?: ReturnType<typeof consistentAuctionCopy> | null; registrations?: ReturnType<typeof recordedCopy> | null } = {}): void {
  const { auction = consistentAuctionCopy(NOW - 60_000), registrations = recordedCopy() } = o;
  mockStore.clear();
  mockSets.length = 0;
  mockGets.length = 0;
  if (auction) mockStore.set(HIP3_AUCTION_KEY, JSON.stringify(auction));
  if (registrations) mockStore.set(HIP3_REGISTRATIONS_KEY, JSON.stringify(registrations));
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
  const { HyperliquidReferenceClient } = require('../../../src/clients/hyperliquid/perp/perp.reference.client') as typeof import('../../../src/clients/hyperliquid/perp/perp.reference.client');
  jest.spyOn(HyperliquidReferenceClient.prototype, 'perpDeployAuctionStatus').mockImplementation(upstream);
  const { HypeDexerHip3Client } = require('../../../src/clients/hypedexer/rest/hip3/hip3.client') as typeof import('../../../src/clients/hypedexer/rest/hip3/hip3.client');
  jest.spyOn(HypeDexerHip3Client.prototype, 'getAuctionsHistory').mockImplementation(upstream);
  const app = express();
  app.use('/hip3', (require('../../../src/routes/hip3/hip3.routes') as typeof import('../../../src/routes/hip3/hip3.routes')).default);
  return { app, upstream };
}

beforeEach(() => {
  clock = NOW;
  delete process.env.HIP3_ENABLED;
  delete process.env.HIP3_AUCTION_HISTORY_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /hip3/auctions', () => {
  it('serves the five blocks as the contract says, with the cache headers, and calls nothing upstream, writes nothing', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/auctions');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = hip3AuctionsSchema.parse(res.body.data);
    expect(data.query).toEqual({ window: 'all', history: 20 });
    expect(data.updatedAt).toBe(NOW);
    expect(data.current).toMatchObject({ status: 'ok', source: ['hyperliquid'] });
    expect(data.history).toMatchObject({ status: 'ok', source: ['hypedexer'] });
    expect(data.history.data?.rows).toHaveLength(20);
    expect(data.byDex).toMatchObject({ status: 'ok' });
    expect(data.byDex.data?.total).toBe(254);
    expect(data.causes.data?.failed).toBe(43);
    expect(data.ribbon.data?.closed).toBe(16);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip3-auctions-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
    // Two copies are read: the auction's and the registrations digest's, each once.
    expect(mockGets.filter((key) => key === HIP3_AUCTION_KEY)).toHaveLength(1);
    expect(mockGets.filter((key) => key === HIP3_REGISTRATIONS_KEY)).toHaveLength(1);
  });

  it('answers each window and each history size from the same copies: a window changes only the registrations blocks, a size only the history', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const get = async (query: string) => hip3AuctionsSchema.parse((await request(app).get(`/hip3/auctions${query}`)).body.data);
    const all = await get('');
    const d30 = await get('?window=30d');
    const d90 = await get('?window=90d');
    expect(d30.query.window).toBe('30d');
    expect(d30.byDex.data).toMatchObject({ window: '30d', total: 1 });
    expect(d90.byDex.data?.window).toBe('90d');
    expect(d90.byDex.data?.total).toBeGreaterThan(d30.byDex.data?.total ?? 0);
    expect(all.byDex.data?.total).toBe(254);
    expect(d30.current).toEqual(all.current);
    expect(d30.history).toEqual(all.history);
    const ten50 = await get('?history=50');
    const ten100 = await get('?history=100');
    // The recording holds 20 slots: a size above it gives what exists.
    expect(ten50.history.data?.rows).toHaveLength(20);
    expect(ten100.history.data?.rows).toHaveLength(20);
    expect(ten50.query.history).toBe(50);
    expect(ten50.byDex).toEqual(all.byDex);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers 304 to a client that holds the ETag, until a figure changes, and another ETag for another query', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip3/auctions');
    const again = await request(app).get('/hip3/auctions').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    // 11 seconds later the answer is rebuilt, but the price is the price at the read and nothing moved: still a 304.
    clock += 11_000;
    expect((await request(app).get('/hip3/auctions').set('If-None-Match', first.headers.etag)).status).toBe(304);
    expect((await request(app).get('/hip3/auctions?window=30d').set('If-None-Match', first.headers.etag)).status).toBe(200);
    // Past the stale limit the status changes: a new body.
    clock = NOW - 60_000 + HIP3_AUCTION_STALE_AFTER_MS + 1;
    const stale = await request(app).get('/hip3/auctions').set('If-None-Match', first.headers.etag);
    expect(stale.status).toBe(200);
    expect(stale.body.data.current).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.AUCTION_STALE] });
  });

  it('says the history is unavailable, with its reason, when the switch is off, and still gives the current auction', async () => {
    keepCopies();
    process.env.HIP3_AUCTION_HISTORY_ENABLED = 'false';
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/auctions');
    expect(res.status).toBe(200);
    const data = hip3AuctionsSchema.parse(res.body.data);
    expect(data.history).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.AUCTION_HISTORY_OFF], data: null });
    expect(data.current.status).toBe('ok');
    expect(data.current.data?.status).toBe('open');
    expect(data.current.data?.lastCleared).toBeNull();
    expect(data.ribbon.reasons).toContain(HIP3_REASON.AUCTION_HISTORY_OFF);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('serves a stale current auction as stale, with the figures it has, once the copy is six minutes old', async () => {
    keepCopies({ auction: consistentAuctionCopy(NOW - 7 * 60_000) });
    const { app } = loadApp();
    const data = hip3AuctionsSchema.parse((await request(app).get('/hip3/auctions')).body.data);
    expect(data.current).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.AUCTION_STALE] });
    expect(data.current.data?.priceAtReadHype).not.toBeNull();
  });

  it("gives Hyperliquid's own price and the reason when the rule and the source disagree by more than the tolerance (formula gap)", async () => {
    const copy = consistentAuctionCopy(NOW - 60_000);
    keepCopies({ auction: { ...copy, state: { ...copy.state, currentGasHype: (copy.state.currentGasHype ?? 0) + 3 } } });
    const { app } = loadApp();
    const data = hip3AuctionsSchema.parse((await request(app).get('/hip3/auctions')).body.data);
    expect(data.current).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.AUCTION_FORMULA_GAP] });
    expect(data.current.data?.priceAtReadHype).toBeCloseTo(copy.state.currentGasHype! + 3, 9);
    expect(Math.abs(data.current.data?.formulaGapHype ?? 0)).toBeGreaterThan(2.9);
  });

  it('still answers when only one input has a copy: the registrations blocks without the auction, the auction without the digest', async () => {
    keepCopies({ auction: null });
    const noAuction = hip3AuctionsSchema.parse((await request(loadApp().app).get('/hip3/auctions')).body.data);
    expect(noAuction.current).toMatchObject({ status: 'unavailable', reasons: [HIP3_REASON.AUCTION_NO_COPY] });
    expect(noAuction.history.status).toBe('unavailable');
    expect(noAuction.byDex.status).toBe('ok');
    expect(noAuction.ribbon.status).toBe('partial');
    keepCopies({ registrations: null });
    const noDigest = hip3AuctionsSchema.parse((await request(loadApp().app).get('/hip3/auctions')).body.data);
    expect(noDigest.current.status).toBe('ok');
    expect(noDigest.byDex).toMatchObject({ status: 'unavailable', reasons: [HIP3_REASON.REGISTRATIONS_NO_COPY] });
    expect(noDigest.causes.status).toBe('unavailable');
  });

  it('refuses a parameter outside its enumeration with a 400, before anything is read', async () => {
    keepCopies();
    const { app } = loadApp();
    const bad = ['?window=7d', '?window=ALL', '?window=30d&window=90d', '?history=0', '?history=10', '?history=21', '?history=101', '?history=1000', '?history=abc', '?history=020', '?history=20&history=50', '?history=-20', '?history=20.0', '?history='];
    for (const query of bad) {
      const res = await request(app).get(`/hip3/auctions${query}`);
      expect([query, res.status]).toEqual([query, 400]);
    }
    expect(mockGets).toEqual([]);
    for (const ok of ['?history=20', '?history=50', '?history=100', '?window=all&history=100']) {
      expect([ok, (await request(app).get(`/hip3/auctions${ok}`)).status]).toEqual([ok, 200]);
    }
  });

  it('is 503 with Retry-After when neither loop has written a copy yet', async () => {
    keepCopies({ auction: null, registrations: null });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/auctions');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_AUCTIONS_UNAVAILABLE' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('is 503 HIP3_DISABLED while HIP3_ENABLED=false, before anything is read', async () => {
    keepCopies();
    process.env.HIP3_ENABLED = 'false';
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/auctions');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_DISABLED' });
    expect(mockGets).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('refuses a non-GET method', async () => {
    keepCopies();
    expect((await request(loadApp().app).post('/hip3/auctions')).status).toBe(404);
  });
});
