/**
 * GET /hip3/registrations through the real route and services. The only fakes: Redis (the digest the loop keeps and
 * the copies the DEX registry reads), and upstream spies that throw, which prove that a request never reads the
 * feed, never calls Hyperliquid or the data indexer, and never writes. No database is involved.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { HIP3_REGISTRATIONS_KEY, HIP3_REGISTRATIONS_MAX_PAGE, HIP3_REGISTRATIONS_STALE_AFTER_MS } from '../../../src/constants/hip3';
import { PERPS_CAPS_KEY } from '../../../src/constants/perps.cache';
import { registrationsPageSchema } from '../../../src/contracts/hip3/registrations';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { RECORDED_AT, recordedCapsCopy, recordedUniverse, RECORDED_NATIVE } from '../../fixtures/hip3/overview-inputs';
import { RECORDED_FEED, RECORDED_FEED_AT, recordedCopy } from '../../fixtures/hip3/registrations-inputs';
import { buildRegistrationsCopy } from '../../../src/services/hip3/hip3.registrations';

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
    set: async (key: string, value: string) => {
      mockSets.push(key);
      mockStore.set(key, value);
    },
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    isHealthy: () => true,
    getClient: () => ({ get: async (key: string) => mockStore.get(key) ?? null }),
  },
}));

let clock = RECORDED_FEED_AT + 60_000;

/** The digest, and (unless `market` is false) the market copies the DEX registry reads. */
function keepCopies(o: { digest?: ReturnType<typeof recordedCopy> | null; market?: boolean } = {}): void {
  const { digest = recordedCopy(), market = true } = o;
  mockStore.clear();
  mockSets.length = 0;
  mockGets.length = 0;
  if (digest) mockStore.set(HIP3_REGISTRATIONS_KEY, JSON.stringify(digest));
  if (market) {
    mockStore.set('perp:raw_data', JSON.stringify(RECORDED_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(RECORDED_AT - 5_000));
    mockStore.set('hip3:universe', JSON.stringify({ ...recordedUniverse(), readAt: RECORDED_AT - 30_000, liveAt: RECORDED_AT - 5_000, comparison: null }));
    mockStore.set(PERPS_CAPS_KEY, JSON.stringify(recordedCapsCopy(RECORDED_AT - 60_000)));
  }
}

function loadApp(): { app: express.Express; upstream: jest.Mock; feed: jest.Mock } {
  jest.resetModules();
  const upstream = jest.fn(() => {
    throw new Error('an upstream was called from a request');
  });
  const feed = jest.fn(() => {
    throw new Error('the feed was read from a request');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream);
  jest.spyOn(BaseApiService.prototype, 'get').mockImplementation(upstream);
  const { HypurrscanFeedsService } = require('../../../src/services/hypurrscan/hypurrscanFeeds.service') as typeof import('../../../src/services/hypurrscan/hypurrscanFeeds.service');
  const { HypurrscanFeedsClient } = require('../../../src/clients/hypurrscan/feeds.client') as typeof import('../../../src/clients/hypurrscan/feeds.client');
  jest.spyOn(HypurrscanFeedsService.prototype, 'getPastAuctionsPerp').mockImplementation(feed);
  jest.spyOn(HypurrscanFeedsService.prototype, 'getPastAuctionsPerpFresh').mockImplementation(feed);
  jest.spyOn(HypurrscanFeedsClient.prototype, 'getPastAuctionsPerp').mockImplementation(feed);
  const app = express();
  app.use('/hip3', (require('../../../src/routes/hip3/hip3.routes') as typeof import('../../../src/routes/hip3/hip3.routes')).default);
  return { app, upstream, feed };
}

beforeEach(() => {
  clock = RECORDED_FEED_AT + 60_000;
  delete process.env.HIP3_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /hip3/registrations', () => {
  it('serves the first page of every attempt as the contract says, with the cache headers, and reads nothing upstream', async () => {
    keepCopies();
    const { app, upstream, feed } = loadApp();
    const res = await request(app).get('/hip3/registrations');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = registrationsPageSchema.parse(res.body.data);
    expect(data).toMatchObject({ status: 'ok', total: 297, pages: 6, page: 1, pageSize: 50, truncated: false, source: ['liquidterminal'] });
    expect(data.rows).toHaveLength(50);
    expect(data.counts).toEqual({ ok: 254, failed: 43 });
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip3-registrations-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(feed).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
    // The only key a request reads is the digest (and the copies the registry is made of).
    expect(mockGets).toContain(HIP3_REGISTRATIONS_KEY);
    expect(mockGets.filter((key) => key === HIP3_REGISTRATIONS_KEY)).toHaveLength(1);
  });

  it('answers 304 to a client that holds the ETag, and another ETag for another page', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip3/registrations?status=failed');
    const again = await request(app).get('/hip3/registrations?status=failed').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    // A few seconds later nothing changed: still a 304. Sixteen minutes later the digest is stale: a new body.
    clock += 5_000;
    expect((await request(app).get('/hip3/registrations?status=failed').set('If-None-Match', first.headers.etag)).status).toBe(304);
    const other = await request(app).get('/hip3/registrations?status=ok');
    expect(other.headers.etag).not.toBe(first.headers.etag);
    clock = RECORDED_FEED_AT + HIP3_REGISTRATIONS_STALE_AFTER_MS + 1;
    const stale = await request(app).get('/hip3/registrations?status=failed').set('If-None-Match', first.headers.etag);
    expect(stale.status).toBe(200);
    expect(stale.body.data).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.REGISTRATIONS_STALE] });
  });

  it('filters: failed only, one DEX, a window, a second page, and the attempts that name no DEX', async () => {
    keepCopies();
    const { app } = loadApp();
    const get = async (query: string) => registrationsPageSchema.parse((await request(app).get(`/hip3/registrations${query}`)).body.data);
    const failed = await get('?status=failed');
    expect(failed).toMatchObject({ total: 43, pages: 1 });
    expect(failed.rows.every((row) => row.status === 'failed' && row.cause !== null)).toBe(true);
    const xyz = await get('?dex=xyz&status=ok');
    expect(xyz.total).toBe(119);
    expect(xyz.query.dex).toBe('xyz');
    const second = await get('?page=2');
    expect(second).toMatchObject({ page: 2, total: 297 });
    const first = await get('?page=1');
    expect(second.rows[0].time).toBeLessThan(first.rows[49].time);
    expect(new Set([...first.rows, ...second.rows].map((row) => row.hash)).size).toBe(100);
    const recent = await get('?window=30d');
    expect(recent.counts).toEqual({ ok: 1, failed: 1 });
    expect(recent.windowEndsAt).toBe(RECORDED_FEED_AT);
    expect(await get('?dex=none')).toMatchObject({ total: 10, query: { dex: 'none' } });
    // The DEX is matched whatever its case, and answered in the registry's spelling.
    expect(await get('?dex=XYZ&status=ok')).toMatchObject({ total: 119, query: { dex: 'xyz' } });
  });

  it('answers an empty page, not an error, for a DEX with nothing in the window and for a page past the end', async () => {
    keepCopies();
    const { app } = loadApp();
    const none = await request(app).get('/hip3/registrations?dex=mkts&window=30d');
    expect(none.status).toBe(200);
    expect(registrationsPageSchema.parse(none.body.data)).toMatchObject({ total: 0, pages: 0, rows: [], counts: { ok: 0, failed: 0 } });
    const beyond = await request(app).get('/hip3/registrations?page=40');
    expect(registrationsPageSchema.parse(beyond.body.data)).toMatchObject({ rows: [], total: 297, pages: 6, page: 40 });
  });

  it('refuses a parameter outside its enumeration or its bounds with a 400, before anything is read', async () => {
    keepCopies();
    const { app, feed } = loadApp();
    const bad = [
      '?status=pending',
      '?status=ok&status=failed',
      '?window=7d',
      '?window=ALL',
      '?page=0',
      '?page=-1',
      '?page=1.5',
      '?page=abc',
      '?page=01',
      `?page=${HIP3_REGISTRATIONS_MAX_PAGE + 1}`,
      '?page=99999999999',
      '?dex=',
      '?dex=xyz:AAPL',
      '?dex=a%20b',
      `?dex=${'a'.repeat(33)}`,
      '?dex=xyz&dex=io',
    ];
    for (const query of bad) {
      const res = await request(app).get(`/hip3/registrations${query}`);
      expect([query, res.status]).toEqual([query, 400]);
    }
    expect(mockGets).toEqual([]);
    expect(feed).not.toHaveBeenCalled();
    expect((await request(app).get(`/hip3/registrations?page=${HIP3_REGISTRATIONS_MAX_PAGE}`)).status).toBe(200);
  });

  it('is 404 for a DEX the registry does not know, whatever it looks like, and builds no page', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const answers = require('../../../src/services/hip3/hip3.registrations') as typeof import('../../../src/services/hip3/hip3.registrations');
    const page = jest.spyOn(answers, 'registrationsPage');
    // `rrrrr` only ever failed, `zq8621` too: a name that never registered a market is no DEX.
    for (const dex of ['nope', 'rrrrr', 'zq8621', 'xy', '__proto__', 'constructor']) {
      const res = await request(app).get(`/hip3/registrations?dex=${dex}`);
      expect([dex, res.status]).toEqual([dex, 404]);
      expect(res.body).toEqual({ success: false, error: 'Unknown DEX', code: 'HIP3_DEX_UNKNOWN' });
    }
    expect(page).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
    // The spy is wired: a DEX that exists does build a page.
    expect((await request(app).get('/hip3/registrations?dex=flx')).status).toBe(200);
    expect(page).toHaveBeenCalledTimes(1);
  });

  it('knows the DEX of the digest even with no market snapshot, and a DEX that registered since', async () => {
    keepCopies({ market: false });
    const { app } = loadApp();
    expect((await request(app).get('/hip3/registrations?dex=flx')).status).toBe(200);
    expect((await request(app).get('/hip3/registrations?dex=nope')).status).toBe(404);
  });

  it('adds a DEX that registered its first market to the registry before the universe lists it', async () => {
    const template = RECORDED_FEED.find((row) => (row as { action?: unknown; error?: unknown }).action && (row as { error?: unknown }).error === null) as { action: { registerAsset: Record<string, unknown> } };
    const first = { ...template, hash: '0xnewdex', time: RECORDED_FEED_AT - 1_000, action: { ...template.action, registerAsset: { ...template.action.registerAsset, dex: 'NewDex', assetRequest: { coin: 'newdex:AAA' } } } };
    keepCopies({ digest: buildRegistrationsCopy([...RECORDED_FEED, first], RECORDED_FEED_AT) });
    const { app } = loadApp();
    const res = await request(app).get('/hip3/registrations?dex=newdex&status=ok');
    expect(res.status).toBe(200);
    expect(registrationsPageSchema.parse(res.body.data)).toMatchObject({ total: 1, query: { dex: 'newdex' } });
  });

  it('is 503 with Retry-After when the loop has written no digest yet, 404 and 400 aside', async () => {
    keepCopies({ digest: null });
    const { app, upstream, feed } = loadApp();
    const res = await request(app).get('/hip3/registrations');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_REGISTRATIONS_UNAVAILABLE' });
    expect(upstream).not.toHaveBeenCalled();
    expect(feed).not.toHaveBeenCalled();
  });

  it('says partial, with its reason, when the digest holds rows it could not read, and truncated when the window reaches the dropped rows', async () => {
    keepCopies({ digest: buildRegistrationsCopy([...RECORDED_FEED, { time: 3 }], RECORDED_FEED_AT, 100) });
    const { app } = loadApp();
    const all = registrationsPageSchema.parse((await request(app).get('/hip3/registrations')).body.data);
    expect(all).toMatchObject({ status: 'partial', truncated: true, total: 100, pages: 2 });
    expect(all.reasons).toEqual(expect.arrayContaining([HIP3_REASON.REGISTRATIONS_ROWS_UNREAD, HIP3_REASON.REGISTRATIONS_TRUNCATED]));
    const recent = registrationsPageSchema.parse((await request(app).get('/hip3/registrations?window=90d')).body.data);
    expect(recent).toMatchObject({ truncated: false, status: 'partial', reasons: [HIP3_REASON.REGISTRATIONS_ROWS_UNREAD] });
  });

  it('is 503 HIP3_DISABLED while HIP3_ENABLED=false, before anything is read', async () => {
    keepCopies();
    process.env.HIP3_ENABLED = 'false';
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/registrations');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_DISABLED' });
    expect(mockGets).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('refuses a non-GET method', async () => {
    keepCopies();
    expect((await request(loadApp().app).post('/hip3/registrations')).status).toBe(404);
  });
});
