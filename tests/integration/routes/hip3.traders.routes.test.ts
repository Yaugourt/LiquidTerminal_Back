/**
 * GET /hip3/dexs/:dex/traders through the real route, services and view scheduler. The only fakes: Redis (the copies
 * the loops and the scheduler keep), the process-local `allPerpMetas` copy, and upstream spies that throw (the global
 * fetch, the shared HTTP client and the data indexer's HIP-3 service itself). The ranking rows are the REAL answers of
 * the provider of 2026-12-08 (xyz, mkts) and the recording of 2026-12-07 (hyna, halted), see
 * tests/fixtures/hip3/traders-inputs.ts.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { HIP3_REGISTRY_KEY, hip3TradersViewKey } from '../../../src/constants/hip3';
import { PERPS_CAPS_KEY, PERPS_CATEGORIES_KEY, PERPS_LIMITS_KEY } from '../../../src/constants/perps.cache';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { hip3TradersSchema } from '../../../src/contracts/hip3/traders';
import { RECORDED_AT, RECORDED_METAS, RECORDED_NATIVE, recordedCapsCopy, recordedCategories, recordedUniverse } from '../../fixtures/hip3/overview-inputs';
import { recordedLimitsWithSizeCap, recordedRegistryCopy } from '../../fixtures/hip3/dexs-inputs';
import { measuredView, storedTradersView } from '../../fixtures/hip3/traders-inputs';
import { tradersViewOf } from '../../../src/services/hip3/hip3.traders';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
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
/** The moment the ranking views were read: half an hour before the answers are served. */
const readAt = (): number => RECORDED_AT - 30 * 60_000;
const traderKey = (dex: string): string => `${hip3TradersViewKey(dex)}:swr`;

interface Copies {
  snapshot?: boolean;
  /** The views held, by DEX. */
  views?: Record<string, string>;
}

function keepCopies(o: Copies = {}): void {
  const { snapshot = true, views = { xyz: storedTradersView(measuredView('xyz'), readAt()), mkts: storedTradersView(measuredView('mkts'), readAt()), hyna: storedTradersView(measuredView('hyna'), readAt()) } } = o;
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
  for (const [dex, stored] of Object.entries(views)) mockStore.set(traderKey(dex), stored);
  mockMetas = { value: RECORDED_METAS, fetchedAt: clock - 5_000 };
}

function loadApp(): { app: express.Express; upstream: jest.Mock; indexer: jest.SpyInstance } {
  jest.resetModules();
  const upstream = jest.fn(() => {
    throw new Error('an upstream was called from a request');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream);
  jest.spyOn(BaseApiService.prototype, 'get').mockImplementation(upstream);
  const { IndexerHip3Service } = require('../../../src/services/indexer/indexer-hip3.service') as typeof import('../../../src/services/indexer/indexer-hip3.service');
  const indexer = jest.spyOn(IndexerHip3Service.prototype, 'getLeaderboard').mockImplementation(upstream);
  const app = express();
  app.use('/hip3', (require('../../../src/routes/hip3/hip3.routes') as typeof import('../../../src/routes/hip3/hip3.routes')).default);
  return { app, upstream, indexer };
}

beforeEach(() => {
  clock = RECORDED_AT;
  delete process.env.HIP3_ENABLED;
  delete process.env.HIP3_TRADERS_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /hip3/dexs/:dex/traders', () => {
  it('serves the ten traders of xyz as the contract says, with the cache headers, and starts no read and no upstream call', async () => {
    keepCopies();
    const { app, upstream, indexer } = loadApp();
    const res = await request(app).get('/hip3/dexs/xyz/traders');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = hip3TradersSchema.parse(res.body.data);
    expect(data).toMatchObject({ dex: 'xyz', status: 'active', updatedAt: readAt() });
    expect(data.traders).toMatchObject({ status: 'ok', readAt: readAt(), source: ['hypedexer'], reasons: [] });
    expect(data.traders.data?.window).toBe('rolling');
    expect(data.traders.data?.rows).toEqual(measuredView('xyz').rows);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip3-dex-traders-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(indexer).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('keeps the zero address of mkts as its first row, flagged, with the values of the source', async () => {
    keepCopies();
    const res = await request(loadApp().app).get('/hip3/dexs/mkts/traders');
    const rows = hip3TradersSchema.parse(res.body.data).traders.data?.rows ?? [];
    expect(rows).toHaveLength(10);
    expect(rows[0]).toEqual({ rank: 1, address: '0x0000000000000000000000000000000000000000', zeroAddress: true, volumeUsd: 8003053.971746001, feesUsd: 0, trades: 509, realizedPnlUsd: -2.9973534765304066e-10 });
    expect(rows.slice(1).some((row) => row.zeroAddress)).toBe(false);
  });

  it('answers for a halted DEX with its ranking and its status', async () => {
    keepCopies();
    const res = await request(loadApp().app).get('/hip3/dexs/hyna/traders');
    expect(res.status).toBe(200);
    const data = hip3TradersSchema.parse(res.body.data);
    expect(data.status).toBe('halted');
    expect(data.traders.status).toBe('ok');
    expect(data.traders.data?.rows).toHaveLength(10);
  });

  it('takes the code in any case and answers with the registry`s spelling and the same ETag', async () => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/hip3/dexs/XYZ/traders');
    expect(res.status).toBe(200);
    expect(hip3TradersSchema.parse(res.body.data).dex).toBe('xyz');
    expect(res.headers.etag).toBe((await request(app).get('/hip3/dexs/xyz/traders')).headers.etag);
  });

  it('answers 304 to a client that holds the ETag, and 200 for another DEX', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip3/dexs/xyz/traders');
    const again = await request(app).get('/hip3/dexs/xyz/traders').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    expect((await request(app).get('/hip3/dexs/mkts/traders').set('If-None-Match', first.headers.etag)).status).toBe(200);
  });

  it('is 404 HIP3_DEX_UNKNOWN for a code the registry does not know, decided before any ranking is looked at; 400 for a code that is no code', async () => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/hip3/dexs/nope/traders');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_DEX_UNKNOWN' });
    expect(mockGets.filter((key) => key.startsWith('hip3:traders:'))).toEqual([]);
    for (const path of ['/hip3/dexs/xy%20z/traders', `/hip3/dexs/${'a'.repeat(80)}/traders`]) expect([path, (await request(app).get(path)).status]).toEqual([path, 400]);
    expect(mockGets.filter((key) => key.startsWith('hip3:traders:'))).toEqual([]);
  });

  it('is 503 HIP3_TRADERS_WARMING with Retry-After while the view has no value, and reads nothing to get one', async () => {
    keepCopies({ views: {} });
    const { app, upstream, indexer } = loadApp();
    const res = await request(app).get('/hip3/dexs/xyz/traders');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_TRADERS_WARMING' });
    expect(upstream).not.toHaveBeenCalled();
    expect(indexer).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('is 503 with Retry-After when there is no market snapshot to name the DEX from (never a 404 then)', async () => {
    keepCopies({ snapshot: false });
    const res = await request(loadApp().app).get('/hip3/dexs/xyz/traders');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ code: 'HIP3_TRADERS_UNAVAILABLE' });
  });

  it('turns stale when the copy is older than two periods, with the reason, and still serves the rows it has', async () => {
    keepCopies();
    const { app } = loadApp();
    clock += 2 * 3_600_000;
    const res = await request(app).get('/hip3/dexs/xyz/traders');
    const data = hip3TradersSchema.parse(res.body.data);
    expect(data.traders).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.TRADERS_STALE], readAt: readAt() });
    expect(data.traders.data?.rows).toHaveLength(10);
  });

  it('says partial with HIP3_TRADERS_NONE and no row for a DEX the provider ranks nobody on', async () => {
    keepCopies({ views: { xyz: storedTradersView(tradersViewOf('xyz', []), readAt()) } });
    const res = await request(loadApp().app).get('/hip3/dexs/xyz/traders');
    expect(res.status).toBe(200);
    const data = hip3TradersSchema.parse(res.body.data);
    expect(data.traders).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.TRADERS_NONE] });
    expect(data.traders.data).toEqual({ window: 'rolling', rows: [], unreadRows: 0 });
  });

  it('says partial with the count of unreadable rows when the provider sent some', async () => {
    const rows = [...(measuredView('xyz').rows.slice(0, 2).map((row) => ({ trader: row.address, total_volume: row.volumeUsd, total_fees: row.feesUsd, total_trades: row.trades, pnl_realized: row.realizedPnlUsd }))), { trader: 5 }];
    keepCopies({ views: { xyz: storedTradersView(tradersViewOf('xyz', rows), readAt()) } });
    const res = await request(loadApp().app).get('/hip3/dexs/xyz/traders');
    const data = hip3TradersSchema.parse(res.body.data);
    expect(data.traders).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.TRADERS_ROWS_UNREAD] });
    expect(data.traders.data).toMatchObject({ unreadRows: 1 });
    expect(data.traders.data?.rows.map((row) => row.rank)).toEqual([1, 2]);
  });

  it('ignores a stored view that does not match the shape: warming, not a broken answer', async () => {
    keepCopies({ views: { xyz: JSON.stringify({ at: readAt(), value: { dex: 'xyz', rows: 'nope' } }) } });
    const res = await request(loadApp().app).get('/hip3/dexs/xyz/traders');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'HIP3_TRADERS_WARMING' });
  });

  it('with HIP3_TRADERS_ENABLED=false answers 200 with the block unavailable, and looks at no ranking, no copy, no upstream', async () => {
    keepCopies();
    process.env.HIP3_TRADERS_ENABLED = 'false';
    const { app, upstream, indexer } = loadApp();
    const res = await request(app).get('/hip3/dexs/xyz/traders');
    expect(res.status).toBe(200);
    const data = hip3TradersSchema.parse(res.body.data);
    expect(data).toMatchObject({ dex: 'xyz', updatedAt: null });
    expect(data.traders).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.TRADERS_OFF], data: null });
    expect(mockGets.filter((key) => key.startsWith('hip3:traders:'))).toEqual([]);
    expect(upstream).not.toHaveBeenCalled();
    expect(indexer).not.toHaveBeenCalled();
    // An unknown code is still a 404 with the switch off.
    expect((await request(app).get('/hip3/dexs/nope/traders')).status).toBe(404);
  });

  it('is 503 HIP3_DISABLED while the whole section is switched off, before anything is read', async () => {
    keepCopies();
    process.env.HIP3_ENABLED = 'false';
    const res = await request(loadApp().app).get('/hip3/dexs/xyz/traders');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'HIP3_DISABLED' });
    expect(mockGets).toEqual([]);
  });

  it('refuses a non-GET method', async () => {
    keepCopies();
    expect((await request(loadApp().app).post('/hip3/dexs/xyz/traders')).status).toBe(404);
  });
});
