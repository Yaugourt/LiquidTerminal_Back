/**
 * GET /hip3/history and GET /hip3/dexs/:dex/history through the real routes, services and view scheduler. The only
 * fakes: Redis (the copies the loops and the scheduler keep), the process-local `allPerpMetas` copy, the historical
 * database (an object with nothing in it, so any query a request started would throw), and an upstream spy that throws.
 * The views are SYNTHETIC (see tests/fixtures/hip3/history-inputs.ts).
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { HIP3_REGISTRY_KEY, hip3HistoryViewKey } from '../../../src/constants/hip3';
import { PERPS_CAPS_KEY, PERPS_CATEGORIES_KEY, PERPS_LIMITS_KEY } from '../../../src/constants/perps.cache';
import { hip3DexHistorySchema, hip3HistorySchema, type Hip3HistoryRange } from '../../../src/contracts/hip3/history';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { RECORDED_AT, RECORDED_METAS, RECORDED_NATIVE, recordedCapsCopy, recordedCategories, recordedUniverse } from '../../fixtures/hip3/overview-inputs';
import { recordedLimitsWithSizeCap, recordedRegistryCopy } from '../../fixtures/hip3/dexs-inputs';
import { recordedHistoryView, storedHistoryView } from '../../fixtures/hip3/history-inputs';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// An object with nothing in it: a request that reached the table would throw on the first call.
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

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
    mget: async (keys: string[]) => {
      mockGets.push(...keys);
      return keys.map((key) => mockStore.get(key) ?? null);
    },
    isHealthy: () => true,
    getClient: () => ({
      get: async (key: string) => {
        mockGets.push(key);
        return mockStore.get(key) ?? null;
      },
    }),
  },
}));

let mockMetas: { value: unknown; fetchedAt: number } | null = null;
jest.mock('../../../src/services/perp/perp-metas', () => ({
  perpMetasSnapshot: { peek: () => mockMetas, get: () => { throw new Error('the metas copy was fetched from a request'); } },
  perpMetasClient: {},
}));

let clock = RECORDED_AT;
/** The moment the views were computed: a minute before the figures are served as of. */
const computedAt = (): number => RECORDED_AT - 60_000;

interface Copies { snapshot?: boolean; views?: Hip3HistoryRange[] }

function keepCopies(o: Copies = {}): void {
  const { snapshot = true, views = ['7d', '30d', '90d', 'all'] } = o;
  mockStore.clear();
  mockSets.length = 0;
  mockGets.length = 0;
  if (snapshot) {
    mockStore.set('perp:raw_data', JSON.stringify(RECORDED_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 5_000));
    mockStore.set('hip3:universe', JSON.stringify({ ...recordedUniverse(), readAt: clock - 30_000, liveAt: clock - 5_000, comparison: null }));
    mockStore.set(PERPS_CAPS_KEY, JSON.stringify(recordedCapsCopy(clock - 60_000)));
    mockStore.set(PERPS_LIMITS_KEY, JSON.stringify(recordedLimitsWithSizeCap(clock - 5 * 60_000)));
    mockStore.set(PERPS_CATEGORIES_KEY, JSON.stringify(recordedCategories(clock - 60_000)));
    mockStore.set(HIP3_REGISTRY_KEY, JSON.stringify(recordedRegistryCopy(clock - 5 * 60_000)));
  }
  for (const range of views) mockStore.set(`${hip3HistoryViewKey(range)}:swr`, storedHistoryView(recordedHistoryView(range, { now: computedAt() })));
  mockMetas = { value: RECORDED_METAS, fetchedAt: clock - 5_000 };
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
  delete process.env.HIP3_HISTORY_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /hip3/history', () => {
  it('serves the 30 days by default, as the contract says, with the cache headers, and starts no query and no upstream call', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/history');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = hip3HistorySchema.parse(res.body.data);
    expect(data.range).toBe('30d');
    expect(data.updatedAt).toBe(computedAt());
    expect(data.history).toMatchObject({ status: 'ok', readAt: computedAt(), source: ['liquidterminal'], reasons: [] });
    expect(data.history.data?.days).toHaveLength(31);
    expect(data.history.data?.dexes.map((entry) => entry.dex)).toEqual(['xyz', 'io', 'para', 'mkts', 'abcd', 'cash', 'flx', 'hyna', 'km', 'vntl']);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip3-history-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('serves each range from its own view, 7 and 90 days and all of it', async () => {
    keepCopies();
    const { app } = loadApp();
    const lengths: Record<string, number> = {};
    for (const range of ['7d', '30d', '90d', 'all'] as const) {
      const res = await request(app).get(`/hip3/history?range=${range}`);
      expect(res.status).toBe(200);
      const data = hip3HistorySchema.parse(res.body.data);
      expect(data.range).toBe(range);
      lengths[range] = data.history.data?.days.length ?? 0;
    }
    // The table starts 30 days ago: 90 d and all stop where the record starts, and say so.
    expect(lengths).toEqual({ '7d': 8, '30d': 31, '90d': 31 + 60, all: 31 });
  });

  it('says the table starts inside the range: partial, with the first day, and the days before it null and not missing', async () => {
    keepCopies();
    const res = await request(loadApp().app).get('/hip3/history?range=90d');
    const data = hip3HistorySchema.parse(res.body.data);
    expect(data.history).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.HISTORY_SINCE] });
    expect(data.history.data?.coverage).toEqual({ tableFirstDay: '2026-11-07', missingDays: 0 });
    const xyz = data.history.data?.dexes.find((entry) => entry.dex === 'xyz');
    expect(xyz?.volumeUsd.slice(0, 60).every((value) => value === null)).toBe(true);
    expect(xyz?.coverage.missing).toBe(0);
  });

  it('answers 304 to a client that holds the ETag, and a new ETag once a newer copy of the view is there', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip3/history');
    const again = await request(app).get('/hip3/history').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    // A different range is a different body.
    const other = await request(app).get('/hip3/history?range=7d').set('If-None-Match', first.headers.etag);
    expect(other.status).toBe(200);
    expect(other.headers.etag).not.toBe(first.headers.etag);
  });

  it('turns stale when the copy is older than two periods, with the reason', async () => {
    keepCopies();
    const { app } = loadApp();
    clock += 11 * 60_000;
    const res = await request(app).get('/hip3/history');
    const data = hip3HistorySchema.parse(res.body.data);
    expect(data.history).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.HISTORY_STALE] });
  });

  it('is 400 for a range that is not one of the four, a repeated range, and an empty one; nothing is read', async () => {
    keepCopies();
    const { app } = loadApp();
    for (const query of ['range=1y', 'range=', 'range=7d&range=30d', 'range=ALL']) {
      const res = await request(app).get(`/hip3/history?${query}`);
      expect([query, res.status]).toEqual([query, 400]);
    }
    expect(mockGets).toEqual([]);
  });

  it('is 503 HIP3_HISTORY_WARMING with Retry-After while the view has no value yet, and runs no query to get one', async () => {
    keepCopies({ views: [] });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/history?range=90d');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_HISTORY_WARMING' });
    expect(upstream).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('answers 200 with an unavailable block, and its reason, for a table that holds no HIP-3 row', async () => {
    keepCopies({ views: [] });
    const { buildHistoryView } = require('../../../src/services/hip3/hip3.history') as typeof import('../../../src/services/hip3/hip3.history');
    const empty = buildHistoryView('30d', computedAt(), null, []);
    mockStore.set(`${hip3HistoryViewKey('30d')}:swr`, storedHistoryView(empty));
    const res = await request(loadApp().app).get('/hip3/history');
    expect(res.status).toBe(200);
    const data = hip3HistorySchema.parse(res.body.data);
    expect(data.history).toMatchObject({ status: 'unavailable', data: null, reasons: [HIP3_REASON.HISTORY_NO_ROWS] });
  });

  it('keeps answering without the market snapshot: the figures stand, the statuses of the DEX are null', async () => {
    keepCopies({ snapshot: false });
    const res = await request(loadApp().app).get('/hip3/history');
    expect(res.status).toBe(200);
    const data = hip3HistorySchema.parse(res.body.data);
    expect(data.history.data?.dexes.every((entry) => entry.status === null)).toBe(true);
    expect(data.history.data?.dexes.map((entry) => entry.dex).sort()).toEqual(['hyna', 'io', 'km', 'mkts', 'para', 'vntl', 'xyz']);
  });

  it('is 503 while the section or its history is switched off, before anything is read', async () => {
    keepCopies();
    process.env.HIP3_ENABLED = 'false';
    const { app } = loadApp();
    expect((await request(app).get('/hip3/history')).body).toMatchObject({ code: 'HIP3_DISABLED' });
    delete process.env.HIP3_ENABLED;
    process.env.HIP3_HISTORY_ENABLED = 'false';
    const second = loadApp().app;
    const res = await request(second).get('/hip3/history');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_HISTORY_DISABLED' });
    expect((await request(second).get('/hip3/dexs/xyz/history')).body).toMatchObject({ code: 'HIP3_HISTORY_DISABLED' });
    expect(mockGets).toEqual([]);
  });

  it('refuses a non-GET method', async () => {
    keepCopies();
    expect((await request(loadApp().app).post('/hip3/history')).status).toBe(404);
  });
});

describe('GET /hip3/dexs/:dex/history', () => {
  it('serves one DEX as a slice of the section`s view: the same series, the same days, no other key looked at', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const section = hip3HistorySchema.parse((await request(app).get('/hip3/history?range=30d')).body.data);
    mockGets.length = 0;
    const res = await request(app).get('/hip3/dexs/xyz/history?range=30d');
    expect(res.status).toBe(200);
    const data = hip3DexHistorySchema.parse(res.body.data);
    expect(data).toMatchObject({ range: '30d', dex: 'xyz', updatedAt: computedAt() });
    expect(data.history).toMatchObject({ status: 'ok', reasons: [] });
    expect(data.history.data?.series).toEqual(section.history.data?.dexes.find((entry) => entry.dex === 'xyz'));
    expect(data.history.data?.days).toEqual(section.history.data?.days);
    expect(res.headers.etag).toMatch(/^W\/"hip3-dex-history-[0-9a-f]{16}"$/);
    // The 30 d view is already held in RAM by the section's request: the slice reads nothing more, and no other range.
    expect(mockGets.filter((key) => key.startsWith('hip3:history:v1:') && key !== `${hip3HistoryViewKey('30d')}:swr`)).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('takes the code in any case and answers with the registry`s spelling', async () => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/hip3/dexs/XYZ/history');
    expect(res.status).toBe(200);
    expect(hip3DexHistorySchema.parse(res.body.data).dex).toBe('xyz');
    expect(res.headers.etag).toBe((await request(app).get('/hip3/dexs/xyz/history')).headers.etag);
  });

  it('answers 200 with an EMPTY series and its reason for a halted DEX the table has no row of', async () => {
    keepCopies();
    const res = await request(loadApp().app).get('/hip3/dexs/cash/history?range=7d');
    expect(res.status).toBe(200);
    const data = hip3DexHistorySchema.parse(res.body.data);
    expect(data.history).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.HISTORY_DEX_NO_ROWS] });
    expect(data.history.data?.series).toMatchObject({ dex: 'cash', status: 'halted', volumeUsd: [], oiUsd: [], reason: HIP3_REASON.HISTORY_DEX_NO_ROWS });
    expect(data.history.data?.days).toHaveLength(8);
  });

  it('gives a halted DEX that traded its days, and stops them where it halted', async () => {
    keepCopies();
    const res = await request(loadApp().app).get('/hip3/dexs/hyna/history');
    const series = hip3DexHistorySchema.parse(res.body.data).history.data?.series;
    expect(series?.status).toBe('halted');
    expect(series?.coverage).toMatchObject({ firstDay: '2026-11-07', lastDay: '2026-11-23', present: 17, missing: 0 });
    expect(series?.volumeUsd.slice(0, 17).every((value) => value !== null)).toBe(true);
    expect(series?.volumeUsd.slice(17).every((value) => value === null)).toBe(true);
    expect(series?.figures.volume.lastTradedDay).toBe('2026-11-23');
  });

  it('is 404 HIP3_DEX_UNKNOWN for a code the registry does not know, decided before the view is looked at', async () => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/hip3/dexs/nope/history');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_DEX_UNKNOWN' });
    expect(mockGets.filter((key) => key.startsWith('hip3:history:v1:'))).toEqual([]);
    for (const path of ['/hip3/dexs/xy%20z/history', `/hip3/dexs/${'a'.repeat(80)}/history`]) expect([path, (await request(app).get(path)).status]).toEqual([path, 400]);
  });

  it('is 400 for a bad range, before the DEX is resolved', async () => {
    keepCopies();
    const { app } = loadApp();
    expect((await request(app).get('/hip3/dexs/xyz/history?range=1y')).status).toBe(400);
    expect((await request(app).get('/hip3/dexs/xyz/history?range=7d&range=7d')).status).toBe(400);
    expect(mockGets).toEqual([]);
  });

  it('is 503 HIP3_HISTORY_WARMING while the view has no value yet, and 503 with Retry-After when there is no snapshot to name the DEX from', async () => {
    keepCopies({ views: [] });
    const warming = await request(loadApp().app).get('/hip3/dexs/xyz/history');
    expect(warming.status).toBe(503);
    expect(warming.headers['retry-after']).toBe('5');
    expect(warming.body).toMatchObject({ code: 'HIP3_HISTORY_WARMING' });
    keepCopies({ snapshot: false });
    const none = await request(loadApp().app).get('/hip3/dexs/xyz/history');
    expect(none.status).toBe(503);
    expect(none.body).toMatchObject({ code: 'HIP3_HISTORY_UNAVAILABLE' });
  });

  it('answers 304 to a client that holds the ETag', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip3/dexs/io/history');
    expect((await request(app).get('/hip3/dexs/io/history').set('If-None-Match', first.headers.etag)).status).toBe(304);
    expect((await request(app).get('/hip3/dexs/para/history').set('If-None-Match', first.headers.etag)).status).toBe(200);
  });
});
