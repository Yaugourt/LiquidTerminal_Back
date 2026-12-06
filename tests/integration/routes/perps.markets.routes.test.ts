/**
 * GET /perps/markets, through the real snapshot service and the real HIP-3
 * universe service, with Redis as the only fake: the copies the background
 * loops keep are what a request is built from, and nothing else is reachable.
 *
 * The recorded answer `tests/fixtures/perps/markets-response-2026-11-21.json`
 * is what the route sent for the mockup's reading of 2026-11-21. The front
 * checks its types against it. Set UPDATE_PERPS_FIXTURES=1 to record it again.
 */
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { marketsResponseSchema } from '../../../src/contracts/perps/markets-response';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';

const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
jest.mock('../../../src/middleware/apiRateLimiter', () => ({ marketRateLimiter: pass }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

/** The whole of Redis for this test: a request may read two keys of the native copy and the HIP-3 copy, nothing else. */
const mockStore = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
  },
}));

const RECORDED_AT = Date.UTC(2026, 10, 21, 9, 41, 30);
const FIXTURE = path.join(__dirname, '../../fixtures/perps/markets-response-2026-11-21.json');
let clock = RECORDED_AT;

function keepCopies(copies: { native?: boolean; hip3?: boolean } = { native: true, hip3: true }): void {
  mockStore.clear();
  if (copies.native) {
    mockStore.set('perp:raw_data', JSON.stringify(FULL_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 1_500));
  }
  if (copies.hip3) {
    mockStore.set('hip3:universe', JSON.stringify({ ...FULL_HIP3, readAt: clock - 40_000, liveAt: clock - 12_000, comparison: null }));
  }
}

/** A fresh app and fresh services each time: the snapshot memo and the HIP-3 copy in RAM start empty. */
function loadApp(): { app: express.Express; upstream: jest.Mock } {
  jest.resetModules();
  const upstream = jest.fn(() => {
    throw new Error('an upstream was called from a request');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream);
  jest.spyOn(BaseApiService.prototype, 'get').mockImplementation(upstream);
  const routes = (require('../../../src/routes/perps/perps.routes') as typeof import('../../../src/routes/perps/perps.routes')).default;
  const app = express();
  app.use('/perps', routes);
  return { app, upstream };
}

beforeEach(() => {
  clock = RECORDED_AT;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /perps/markets', () => {
  it('serves the 354 tradable markets, the recorded answer, and reaches no upstream', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/markets');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.success).toBe(true);
    expect(marketsResponseSchema.safeParse(res.body.data).error).toBeUndefined();
    expect(res.body.data).toMatchObject({ status: 'ok', reasons: [], updatedAt: RECORDED_AT, readAt: RECORDED_AT - 12_000 });
    expect(res.body.data.rows).toHaveLength(354);
    expect(upstream).not.toHaveBeenCalled();

    if (process.env.UPDATE_PERPS_FIXTURES === '1') writeFileSync(FIXTURE, JSON.stringify(res.body));
    expect(res.body).toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')));
  });

  it('does not touch Redis for anything but the copies, whatever the number of requests', async () => {
    keepCopies();
    const { app } = loadApp();
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => request(app).get('/perps/markets')));
    // The fake has no `set`, no `publish`, no `subscribe`: any other call would have made these a 500.
    expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 200, 200]);
  });

  it('answers 200 with the native rows and status partial when the HIP-3 copy is missing', async () => {
    keepCopies({ native: true });
    const { app } = loadApp();
    const res = await request(app).get('/perps/markets');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'partial', reasons: ['HIP3_UNIVERSE_NO_COPY'], readAt: RECORDED_AT - 1_500 });
    expect(res.body.data.rows).toHaveLength(179);
    expect(res.body.data.rows.every((row: { dex: string | null }) => row.dex === null)).toBe(true);
    expect(marketsResponseSchema.safeParse(res.body.data).success).toBe(true);
  });

  it('answers 200 with the HIP-3 rows and status partial when the native copy is missing', async () => {
    keepCopies({ hip3: true });
    const { app } = loadApp();
    const res = await request(app).get('/perps/markets');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'partial', reasons: ['NATIVE_CONTEXTS_NO_COPY'] });
    expect(res.body.data.rows).toHaveLength(175);
  });

  it('answers 503 with a machine code when no copy exists at all', async () => {
    keepCopies({});
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/markets');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ success: false, error: 'Perps markets not available yet', code: 'PERPS_MARKETS_UNAVAILABLE' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('marks the answer stale when a copy is older than three times its cadence', async () => {
    keepCopies();
    mockStore.set('perp:raw_data:updated_at', String(clock - 4 * 60_000));
    const { app } = loadApp();
    const res = await request(app).get('/perps/markets');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'stale', reasons: ['NATIVE_CONTEXTS_STALE'], readAt: RECORDED_AT - 4 * 60_000 });
    expect(res.body.data.rows).toHaveLength(354);
  });

  it('filters by DEX (repeatable, `native` for the main one) and by category', async () => {
    keepCopies();
    const { app } = loadApp();
    const ids = (body: { data: { rows: Array<{ id: string }> } }): string[] => body.data.rows.map((r) => r.id);

    const xyz = (await request(app).get('/perps/markets?dex=xyz')).body;
    expect(ids(xyz).length).toBeGreaterThan(0);
    expect(ids(xyz).every((id) => id.startsWith('xyz:'))).toBe(true);

    expect((await request(app).get('/perps/markets?dex=native')).body.data.rows).toHaveLength(179);
    const both = (await request(app).get('/perps/markets?dex=native&dex=xyz')).body;
    expect(ids(both)).toHaveLength(179 + ids(xyz).length);
    expect((await request(app).get('/perps/markets?category=crypto')).body.data.rows).toHaveLength(179);
    expect((await request(app).get('/perps/markets?dex=xyz&category=crypto')).body.data.rows).toEqual([]);
    // The ids of the answer are the same snapshot's: the filter changes the rows, not the figures' source.
    expect(xyz.data.seq).toBe(both.data.seq);
  });

  it('refuses a malformed filter before reading anything', async () => {
    keepCopies();
    const { app } = loadApp();
    for (const query of ['dex=', 'dex=a%20b', `dex=${'x'.repeat(33)}`, 'category=', `category=${'x'.repeat(41)}`]) {
      const res = await request(app).get(`/perps/markets?${query}`);
      expect(res.status).toBe(400);
    }
  });

  it('gives an ETag and answers 304 with no body to a client that already has it', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/markets');
    const etag = first.headers.etag;
    expect(etag).toBe(`W/"perps-markets-${first.body.data.seq}.0"`);
    expect(first.headers['cache-control']).toBe('no-cache');

    const again = await request(app).get('/perps/markets').set('If-None-Match', etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');

    const other = await request(app).get('/perps/markets?dex=xyz').set('If-None-Match', etag);
    expect(other.status).toBe(200);
    expect(other.headers.etag).not.toBe(etag);

    // A new snapshot has a new ETag.
    clock += 2_000;
    const next = await request(app).get('/perps/markets').set('If-None-Match', etag);
    expect(next.status).toBe(200);
    expect(next.body.data.seq).toBeGreaterThan(first.body.data.seq);
  });

  it('serves the same seq to every request of one snapshot window', async () => {
    keepCopies();
    const { app } = loadApp();
    const [a, b] = await Promise.all([request(app).get('/perps/markets'), request(app).get('/perps/markets?dex=xyz')]);
    expect(a.body.data.seq).toBe(b.body.data.seq);
  });
});
