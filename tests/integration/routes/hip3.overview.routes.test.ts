/**
 * GET /hip3/overview through the real route and services. The only fakes: Redis (the copies the loops keep), the
 * process-local `allPerpMetas` copy (peeked at), and an upstream spy that throws, which proves the request starts
 * no call to Hyperliquid or the data indexer. No database is involved.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { hip3OverviewSchema } from '../../../src/contracts/hip3/overview';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { HIP3_AUCTION_KEY, HIP3_REGISTRATIONS_KEY } from '../../../src/constants/hip3';
import { PERPS_CAPS_KEY } from '../../../src/constants/perps.cache';
import { RECORDED_AT, RECORDED_METAS, recordedCapsCopy, recordedUniverse, RECORDED_NATIVE } from '../../fixtures/hip3/overview-inputs';
import fixture from '../../fixtures/hip3/overview-2026-12-07.json';
import { recordedCopy } from '../../fixtures/hip3/registrations-inputs';
import { consistentAuctionCopy } from '../../fixtures/hip3/auction-inputs';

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
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string) => {
      mockSets.push(key);
      mockStore.set(key, value);
    },
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    isHealthy: () => true,
    getClient: () => ({ get: async (key: string) => mockStore.get(key) ?? null }),
  },
}));

let mockMetas: { value: unknown; fetchedAt: number } | null = null;
const mockMetasFetch = jest.fn();
jest.mock('../../../src/services/perp/perp-metas', () => ({
  perpMetasSnapshot: { peek: () => mockMetas, get: (...args: unknown[]) => mockMetasFetch(...args) },
  perpMetasClient: {},
}));

let clock = RECORDED_AT;

function keepCopies(o: { native?: boolean; hip3?: boolean; caps?: boolean; spot?: boolean; metas?: boolean; noReference?: boolean; registrations?: boolean; auction?: boolean } = {}): void {
  const { native = true, hip3 = true, caps = true, spot = true, metas = true, noReference = false, registrations = true, auction = false } = o;
  mockStore.clear();
  mockSets.length = 0;
  if (native) {
    mockStore.set('perp:raw_data', JSON.stringify(RECORDED_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 5_000));
  }
  if (hip3) {
    const universe = recordedUniverse({ reference: !noReference });
    mockStore.set('hip3:universe', JSON.stringify({ ...universe, readAt: clock - 30_000, liveAt: clock - 5_000, comparison: null }));
  }
  if (caps) mockStore.set(PERPS_CAPS_KEY, JSON.stringify(recordedCapsCopy(clock - 60_000)));
  if (registrations) mockStore.set(HIP3_REGISTRATIONS_KEY, JSON.stringify(recordedCopy(clock - 60_000)));
  if (auction) mockStore.set(HIP3_AUCTION_KEY, JSON.stringify(consistentAuctionCopy(clock - 60_000)));
  if (spot) mockStore.set('spot:raw_data', JSON.stringify([{ tokens: fixture.spotTokens }, []]));
  mockMetas = metas ? { value: RECORDED_METAS, fetchedAt: clock - 5_000 } : null;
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
  const app = express();
  app.use('/hip3', (require('../../../src/routes/hip3/hip3.routes') as typeof import('../../../src/routes/hip3/hip3.routes')).default);
  return { app, upstream };
}

beforeEach(() => {
  clock = RECORDED_AT;
  delete process.env.HIP3_ENABLED;
  mockMetasFetch.mockReset().mockImplementation(() => {
    throw new Error('the metas copy was fetched from a request');
  });
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /hip3/overview, the auction block', () => {
  it('is the current auction of the loop copy, read from Redis only', async () => {
    keepCopies({ auction: true });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/overview');
    expect(res.status).toBe(200);
    const data = hip3OverviewSchema.parse(res.body.data);
    expect(data.auction).toMatchObject({ status: 'ok', readAt: clock - 60_000, source: ['hyperliquid'], reasons: [] });
    expect(data.auction.data).toMatchObject({ status: 'open', slot: { floorHype: 500, durationS: 111_600 } });
    expect(upstream).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });
});

describe('GET /hip3/overview', () => {
  it('serves the blocks as the contract says, with the cache headers, and starts no upstream call', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/overview');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = hip3OverviewSchema.parse(res.body.data);
    for (const key of ['glance', 'byDex', 'oracleGap', 'halted', 'registrations'] as const) expect([key, data[key].status]).toEqual([key, 'ok']);
    expect([data.history.status, data.history.data]).toEqual(['unavailable', null]);
    // No copy of the auction loop here: the block says so, with its reason, and the other blocks are not held back.
    expect(data.auction).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.AUCTION_NO_COPY], data: null });
    expect(data.registrations.data?.counts).toMatchObject({ registered: 254, failed: 43 });
    expect(data.halted.data?.rows.map((row) => row.createdAt).every((at) => typeof at === 'number')).toBe(true);
    expect(data.glance.data?.markets).toEqual({ listed: 342, live: 185, halted: 157 });
    expect(data.glance.data?.dexes).toEqual({ active: 4, halted: 6 });
    expect(data.updatedAt).toBe(clock);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip3-overview-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockMetasFetch).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('answers 304 to a client that holds the ETag, and a new ETag once the figures change', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip3/overview');
    const again = await request(app).get('/hip3/overview').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    // The snapshot is rebuilt two seconds later with the same figures: still a 304.
    clock += 3_000;
    const rebuilt = await request(app).get('/hip3/overview').set('If-None-Match', first.headers.etag);
    expect(rebuilt.status).toBe(304);
    // Ten minutes later the metas copy is stale: the statuses changed, so did the ETag.
    clock += 20 * 60_000;
    const later = await request(app).get('/hip3/overview').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
  });

  it('is 503 with Retry-After when there is no copy to build from, and nothing was fetched', async () => {
    keepCopies({ native: false, hip3: false });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/overview');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_OVERVIEW_UNAVAILABLE' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('is 503 HIP3_DISABLED for every path while HIP3_ENABLED=false, before anything is read', async () => {
    keepCopies();
    process.env.HIP3_ENABLED = 'false';
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/overview');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_DISABLED' });
    expect((await request(app).get('/hip3/anything')).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('degrades a reference copy missing: 200, the block partial with its reason', async () => {
    keepCopies({ metas: false });
    const res = await request(loadApp().app).get('/hip3/overview');
    expect(res.status).toBe(200);
    const data = hip3OverviewSchema.parse(res.body.data);
    expect(data.byDex).toMatchObject({ status: 'partial' });
    expect(data.byDex.reasons).toContain(HIP3_REASON.METAS_NO_COPY);
    expect(data.glance.status).toBe('ok');
  });

  it('answers 200 with the registrations unavailable, and the halted dates missing, when the loop has written no digest', async () => {
    keepCopies({ registrations: false });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/overview');
    expect(res.status).toBe(200);
    const data = hip3OverviewSchema.parse(res.body.data);
    expect(data.registrations).toMatchObject({ status: 'unavailable', data: null, reasons: [HIP3_REASON.REGISTRATIONS_NO_COPY] });
    expect(data.halted).toMatchObject({ status: 'partial' });
    expect(data.halted.reasons).toContain(HIP3_REASON.REGISTRATIONS_NO_COPY);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('says caps and spot copies are missing without failing', async () => {
    keepCopies({ caps: false, spot: false });
    const res = await request(loadApp().app).get('/hip3/overview');
    const data = hip3OverviewSchema.parse(res.body.data);
    expect(data.halted.status).toBe('partial');
    expect(data.halted.reasons).toEqual(expect.arrayContaining([PERPS_REASON.CAPS_NO_COPY, HIP3_REASON.COLLATERAL_NAME_UNKNOWN]));
  });

  it('still answers, with the fees not read, when the data indexer has given no row', async () => {
    keepCopies({ noReference: true });
    const res = await request(loadApp().app).get('/hip3/overview');
    const data = hip3OverviewSchema.parse(res.body.data);
    expect(data.glance.reasons).toContain(HIP3_REASON.FEES_NOT_READ);
    expect(data.glance.data?.fees.usd).toBeNull();
  });

  it('refuses a non-GET method', async () => {
    keepCopies();
    expect((await request(loadApp().app).post('/hip3/overview')).status).toBe(404);
  });
});
