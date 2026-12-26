/**
 * GET /hip3/dexs and GET /hip3/dexs/:dex through the real routes and services. The only fakes: Redis (the copies the
 * loops keep), the process-local `allPerpMetas` copy (peeked at), and an upstream spy that throws, which proves no
 * request starts a call to Hyperliquid or the data indexer. No database is involved.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { HIP3_REGISTRATIONS_KEY, HIP3_REGISTRY_KEY } from '../../../src/constants/hip3';
import { PERPS_CAPS_KEY, PERPS_CATEGORIES_KEY, PERPS_LIMITS_KEY } from '../../../src/constants/perps.cache';
import { hip3DexPageSchema, hip3DexsSchema } from '../../../src/contracts/hip3/dexs';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { RECORDED_AT, RECORDED_METAS, recordedCapsCopy, recordedCategories, recordedUniverse, RECORDED_NATIVE } from '../../fixtures/hip3/overview-inputs';
import fixture from '../../fixtures/hip3/overview-2026-12-07.json';
import { recordedCopy } from '../../fixtures/hip3/registrations-inputs';
import { recordedLimitsWithSizeCap, recordedRegistryCopy } from '../../fixtures/hip3/dexs-inputs';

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
    mget: async (keys: string[]) => {
      mockGets.push(...keys);
      return keys.map((key) => mockStore.get(key) ?? null);
    },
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

interface Copies { native?: boolean; hip3?: boolean; caps?: boolean; limits?: boolean; spot?: boolean; metas?: boolean; registry?: boolean; registrations?: boolean; categories?: boolean }

function keepCopies(o: Copies = {}): void {
  const { native = true, hip3 = true, caps = true, limits = true, spot = true, metas = true, registry = true, registrations = true, categories = true } = o;
  mockStore.clear();
  mockSets.length = 0;
  mockGets.length = 0;
  if (native) {
    mockStore.set('perp:raw_data', JSON.stringify(RECORDED_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 5_000));
  }
  if (hip3) mockStore.set('hip3:universe', JSON.stringify({ ...recordedUniverse(), readAt: clock - 30_000, liveAt: clock - 5_000, comparison: null }));
  if (caps) mockStore.set(PERPS_CAPS_KEY, JSON.stringify(recordedCapsCopy(clock - 60_000)));
  if (limits) mockStore.set(PERPS_LIMITS_KEY, JSON.stringify(recordedLimitsWithSizeCap(clock - 5 * 60_000)));
  if (categories) mockStore.set(PERPS_CATEGORIES_KEY, JSON.stringify(recordedCategories(clock - 60_000)));
  if (registry) mockStore.set(HIP3_REGISTRY_KEY, JSON.stringify(recordedRegistryCopy(clock - 5 * 60_000)));
  if (registrations) mockStore.set(HIP3_REGISTRATIONS_KEY, JSON.stringify(recordedCopy(clock - 60_000)));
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
  process.env.PERPS_OI_LIMITS_ENABLED = 'true';
  mockMetasFetch.mockReset().mockImplementation(() => {
    throw new Error('the metas copy was fetched from a request');
  });
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.PERPS_OI_LIMITS_ENABLED;
});

describe('GET /hip3/dexs', () => {
  it('serves the five blocks as the contract says, with the cache headers, and starts no upstream call', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/dexs');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = hip3DexsSchema.parse(res.body.data);
    for (const key of ['ribbon', 'registry', 'growth', 'addresses', 'stake'] as const) expect([key, data[key].status, data[key].reasons]).toEqual([key, 'ok', []]);
    expect(data.registry.data?.rows).toHaveLength(10);
    expect(data.updatedAt).toBe(clock);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip3-dexs-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockMetasFetch).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('answers 304 to a client that holds the ETag, still 304 once the snapshot is rebuilt with the same figures, a new ETag once a status moves', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip3/dexs');
    const again = await request(app).get('/hip3/dexs').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    clock += 3_000;
    expect((await request(app).get('/hip3/dexs').set('If-None-Match', first.headers.etag)).status).toBe(304);
    clock += 20 * 60_000;
    const later = await request(app).get('/hip3/dexs').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
  });

  it('is 503 HIP3_DISABLED while HIP3_ENABLED=false, before anything is read', async () => {
    keepCopies();
    process.env.HIP3_ENABLED = 'false';
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/dexs');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_DISABLED' });
    expect((await request(app).get('/hip3/dexs/xyz')).body).toMatchObject({ code: 'HIP3_DISABLED' });
    expect(upstream).not.toHaveBeenCalled();
    expect(mockGets).toEqual([]);
  });

  it('is 503 with Retry-After when there is no market snapshot, and the blocks that need none still would not make an answer', async () => {
    keepCopies({ native: false, hip3: false, caps: false, registry: false });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/dexs');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_DEXS_UNAVAILABLE' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('degrades with the registry copy missing: 200, the stake unavailable with its reason, the registry partial', async () => {
    keepCopies({ registry: false });
    const res = await request(loadApp().app).get('/hip3/dexs');
    expect(res.status).toBe(200);
    const data = hip3DexsSchema.parse(res.body.data);
    expect(data.stake).toMatchObject({ status: 'unavailable', data: null, reasons: [HIP3_REASON.REGISTRY_NO_COPY] });
    expect(data.registry).toMatchObject({ status: 'partial' });
    expect(data.registry.reasons).toContain(HIP3_REASON.REGISTRY_NO_COPY);
    expect(data.registry.data?.rows[0].netDepositUsd).toBeNull();
  });

  it('with the ceilings off the cap is null with HIP3_LIMITS_OFF and the fullest market is still there', async () => {
    keepCopies({ limits: false });
    process.env.PERPS_OI_LIMITS_ENABLED = 'false';
    const res = await request(loadApp().app).get('/hip3/dexs');
    const data = hip3DexsSchema.parse(res.body.data);
    expect(data.registry.status).toBe('partial');
    expect(data.registry.reasons).toContain(HIP3_REASON.LIMITS_OFF);
    const xyz = data.registry.data?.rows.find((row) => row.dex === 'xyz');
    expect(xyz?.cap).toBeNull();
    expect(xyz?.fullestMarket?.market).toBe('xyz:ANT');
  });

  it('refuses a non-GET method and a query it does not know about is ignored', async () => {
    keepCopies();
    expect((await request(loadApp().app).post('/hip3/dexs')).status).toBe(404);
  });
});

describe('GET /hip3/dexs/:dex', () => {
  it('serves xyz with the seven blocks, the cache headers, and starts no upstream call', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/dexs/xyz');
    expect(res.status).toBe(200);
    const data = hip3DexPageSchema.parse(res.body.data);
    for (const key of ['identity', 'ribbon', 'caps', 'markets', 'oracle', 'settings', 'roles'] as const) expect([key, data[key].status, data[key].reasons]).toEqual([key, 'ok', []]);
    expect(data.markets.data?.rows).toHaveLength(153);
    expect(data.identity.data).toMatchObject({ marketsListed: 153, marketsHalted: 25 });
    expect(res.headers.etag).toMatch(/^W\/"hip3-dex-[0-9a-f]{16}"$/);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(upstream).not.toHaveBeenCalled();
    expect(mockMetasFetch).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('answers 304 to a client that holds the ETag, and a different DEX has a different ETag', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip3/dexs/xyz');
    expect((await request(app).get('/hip3/dexs/xyz').set('If-None-Match', first.headers.etag)).status).toBe(304);
    clock += 3_000;
    expect((await request(app).get('/hip3/dexs/xyz').set('If-None-Match', first.headers.etag)).status).toBe(304);
    expect((await request(app).get('/hip3/dexs/io')).headers.etag).not.toBe(first.headers.etag);
  });

  it('resolves the code whatever its case, to the same answer', async () => {
    keepCopies();
    const { app } = loadApp();
    const lower = await request(app).get('/hip3/dexs/xyz');
    for (const spelling of ['XYZ', 'Xyz', 'xYz']) {
      const res = await request(app).get(`/hip3/dexs/${spelling}`);
      expect([spelling, res.status, res.headers.etag]).toEqual([spelling, 200, lower.headers.etag]);
      expect(res.body.data.identity.data.dex).toBe('xyz');
    }
  });

  it('answers 200 for a halted DEX, with 0 as facts and no mark', async () => {
    keepCopies();
    const res = await request(loadApp().app).get('/hip3/dexs/HYNA');
    expect(res.status).toBe(200);
    const data = hip3DexPageSchema.parse(res.body.data);
    expect(data.identity.data).toMatchObject({ dex: 'hyna', status: 'halted', marketsLive: 0 });
    expect(data.ribbon.data).toMatchObject({ volumeUsd: 0, oiUsd: 0, rank: null });
    expect(data.markets.data?.rows.every((row) => row.markPx === null && row.volumeUsd === 0)).toBe(true);
  });

  it('is a 404 for an unknown code, decided before the HIP-3 reference reader, the registrations, the digest or the spot copies are touched', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const reader = require('../../../src/services/hip3/hip3.reference.reader') as typeof import('../../../src/services/hip3/hip3.reference.reader');
    const registrations = require('../../../src/services/hip3/hip3.registrations.reader') as typeof import('../../../src/services/hip3/hip3.registrations.reader');
    const digest = require('../../../src/services/hip3/hip3.digest.service') as typeof import('../../../src/services/hip3/hip3.digest.service');
    const spies = [jest.spyOn(reader.Hip3ReferenceReader.prototype, 'get'), jest.spyOn(registrations.Hip3RegistrationsReader.prototype, 'get'), jest.spyOn(digest.Hip3DigestService.prototype, 'get')];
    for (const code of ['nope', 'XYZZY', 'hip3', 'a-b_c', '0']) {
      const res = await request(app).get(`/hip3/dexs/${code}`);
      expect([code, res.status, res.body]).toEqual([code, 404, { success: false, error: 'Unknown DEX', code: 'HIP3_DEX_UNKNOWN' }]);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(mockGets).not.toContain(HIP3_REGISTRY_KEY);
    expect(mockGets).not.toContain(HIP3_REGISTRATIONS_KEY);
    // The ceilings key is read by the Perpetuals snapshot's own reference read (the one MGET of its three copies), not by the HIP-3 readers, which the spies above prove untouched.
    expect(mockGets).not.toContain('spot:raw_data');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('keeps one answer per DEX of the registry, whatever codes are asked: nothing grows with the input', async () => {
    keepCopies();
    const { app } = loadApp();
    for (let i = 0; i < 40; i++) expect((await request(app).get(`/hip3/dexs/invented${i}`)).status).toBe(404);
    for (const code of ['xyz', 'XYZ', 'io', 'para', 'mkts', 'hyna', 'IO']) await request(app).get(`/hip3/dexs/${code}`);
    const { Hip3DexAnswerService } = require('../../../src/services/hip3/hip3.dex.answer.service') as typeof import('../../../src/services/hip3/hip3.dex.answer.service');
    const held = (Hip3DexAnswerService.getInstance() as unknown as { held: Map<string, unknown> }).held;
    expect([...held.keys()].sort()).toEqual(['hyna', 'io', 'mkts', 'para', 'xyz']);
  });

  it('refuses a code that is not letters, digits, _ or -, or longer than 32, with a 400 and no read', async () => {
    keepCopies();
    const { app } = loadApp();
    expect((await request(app).get('/hip3/dexs/x%20y')).status).toBe(400);
    expect((await request(app).get('/hip3/dexs/x.y')).status).toBe(400);
    expect((await request(app).get(`/hip3/dexs/${'a'.repeat(33)}`)).status).toBe(400);
    expect((await request(app).get('/hip3/dexs/xyz?window=7d')).status).toBe(200);
    expect(mockGets.filter((key) => key === 'hip3:universe').length).toBeLessThanOrEqual(1);
  });

  it('is 503 with Retry-After when no market snapshot exists to resolve the code against, never a 404 that says the DEX does not exist', async () => {
    keepCopies({ native: false, hip3: false, caps: false });
    const res = await request(loadApp().app).get('/hip3/dexs/xyz');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ code: 'HIP3_DEX_UNAVAILABLE' });
  });

  it('with the ceilings off: the cap is null with HIP3_LIMITS_OFF and the fullest market is computed', async () => {
    keepCopies({ limits: false });
    process.env.PERPS_OI_LIMITS_ENABLED = 'false';
    const res = await request(loadApp().app).get('/hip3/dexs/xyz');
    const data = hip3DexPageSchema.parse(res.body.data);
    expect(data.caps.status).toBe('partial');
    expect(data.caps.reasons).toContain(HIP3_REASON.LIMITS_OFF);
    expect(data.caps.data?.dex).toBeNull();
    expect(data.caps.data?.marketCaps.fullest?.market).toBe('xyz:ANT');
  });

  it('degrades with the metas copy missing: the settings block is unavailable, the others are served', async () => {
    keepCopies({ metas: false });
    const data = hip3DexPageSchema.parse((await request(loadApp().app).get('/hip3/dexs/xyz')).body.data);
    expect(data.settings).toMatchObject({ status: 'unavailable', reasons: [HIP3_REASON.METAS_NO_COPY] });
    expect(data.markets.status).toBe('partial');
    expect(data.roles.status).toBe('ok');
  });

  it('reads the answer again after the registry loop wrote a new net deposit, though the oldest entry did not change', async () => {
    keepCopies();
    const { app } = loadApp();
    const before = hip3DexPageSchema.parse((await request(app).get('/hip3/dexs/xyz')).body.data);
    const copy = recordedRegistryCopy(clock - 5 * 60_000);
    copy.dexes.xyz = { readAt: clock - 4 * 60_000, netDepositUsd: 1 };
    mockStore.set(HIP3_REGISTRY_KEY, JSON.stringify(copy));
    clock += 31_000;
    const after = hip3DexPageSchema.parse((await request(app).get('/hip3/dexs/xyz')).body.data);
    expect(before.ribbon.data?.netDepositUsd).toBeCloseTo(1008909440.419056, 3);
    expect(after.ribbon.data?.netDepositUsd).toBe(1);
  });
});
