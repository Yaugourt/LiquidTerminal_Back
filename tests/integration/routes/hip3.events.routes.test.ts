/**
 * GET /hip3/events, and the halt date of GET /hip3/overview and GET /hip3/dexs/:dex, through the real routes, services and
 * view scheduler. The only fakes: Redis (the copies the loops and the scheduler keep), the process-local
 * `allPerpMetas` copy, the historical database (an object with nothing in it, so any query a request started would
 * throw), and an upstream spy that throws. The events are SYNTHETIC (see tests/fixtures/hip3/events-inputs.ts).
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { HIP3_REGISTRY_KEY } from '../../../src/constants/hip3';
import { PERPS_CAPS_KEY, PERPS_CATEGORIES_KEY, PERPS_LIMITS_KEY } from '../../../src/constants/perps.cache';
import { hip3DexPageSchema } from '../../../src/contracts/hip3/dexs';
import { hip3EventsSchema, type Hip3EventsView } from '../../../src/contracts/hip3/events';
import { hip3OverviewSchema } from '../../../src/contracts/hip3/overview';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { RECORDED_AT, RECORDED_METAS, RECORDED_NATIVE, recordedCapsCopy, recordedCategories, recordedUniverse } from '../../fixtures/hip3/overview-inputs';
import { recordedLimitsWithSizeCap, recordedRegistryCopy } from '../../fixtures/hip3/dexs-inputs';
import { storedEventsView, syntheticEventsView } from '../../fixtures/hip3/events-inputs';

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
jest.mock('../../../src/services/perp/perp-metas', () => ({
  perpMetasSnapshot: { peek: () => mockMetas, get: () => { throw new Error('the metas copy was fetched from a request'); } },
  perpMetasClient: {},
}));

let clock = RECORDED_AT;

function keepCopies(o: { view?: Hip3EventsView | null; viewAt?: number } = {}): void {
  const { view = syntheticEventsView(), viewAt = RECORDED_AT - 60_000 } = o;
  mockStore.clear();
  mockSets.length = 0;
  mockStore.set('perp:raw_data', JSON.stringify(RECORDED_NATIVE));
  mockStore.set('perp:raw_data:updated_at', String(clock - 5_000));
  mockStore.set('hip3:universe', JSON.stringify({ ...recordedUniverse(), readAt: clock - 30_000, liveAt: clock - 5_000, comparison: null }));
  mockStore.set(PERPS_CAPS_KEY, JSON.stringify(recordedCapsCopy(clock - 60_000)));
  mockStore.set(PERPS_LIMITS_KEY, JSON.stringify(recordedLimitsWithSizeCap(clock - 5 * 60_000)));
  mockStore.set(PERPS_CATEGORIES_KEY, JSON.stringify(recordedCategories(clock - 60_000)));
  mockStore.set(HIP3_REGISTRY_KEY, JSON.stringify(recordedRegistryCopy(clock - 5 * 60_000)));
  if (view) {
    const [key, value] = storedEventsView(view, viewAt);
    mockStore.set(key, value);
  }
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
  delete process.env.HIP3_EVENTS_ENABLED;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /hip3/events', () => {
  it('serves the newest rows as the contract says, with the cache headers, and starts no query and no upstream call', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/events');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = hip3EventsSchema.parse(res.body.data);
    expect(data.updatedAt).toBe(RECORDED_AT - 60_000);
    expect(data.query).toEqual({ dex: null, kind: null });
    expect(data.events).toMatchObject({ status: 'ok', readAt: RECORDED_AT - 60_000, source: ['liquidterminal'], reasons: [] });
    expect(data.events.data?.matching).toBe(4);
    expect(data.events.data?.rows.map((row) => [row.dex, row.kind, row.scope])).toEqual([['xyz', 'cap_changed', 'dex'], ['xyz', 'leverage', 'market'], ['km', 'fee_scale', 'dex'], ['hyna', 'dex_halted', 'dex']]);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"hip3-events-[0-9a-f]{16}"$/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('slices by DEX, case blind and spelled as the registry spells it, and by kind', async () => {
    keepCopies();
    const { app } = loadApp();
    const byDex = hip3EventsSchema.parse((await request(app).get('/hip3/events?dex=XYZ')).body.data);
    expect(byDex.query).toEqual({ dex: 'xyz', kind: null });
    expect(byDex.events.data?.rows.map((row) => row.dex)).toEqual(['xyz', 'xyz']);
    const byKind = hip3EventsSchema.parse((await request(app).get('/hip3/events?kind=dex_halted')).body.data);
    expect(byKind.events.data?.rows.map((row) => row.dex)).toEqual(['hyna']);
    const both = hip3EventsSchema.parse((await request(app).get('/hip3/events?dex=xyz&kind=leverage')).body.data);
    expect(both.events.data?.rows.map((row) => row.market)).toEqual(['xyz:SOXL']);
  });

  it('answers 200 with an empty list, and says so, for a DEX that has no event', async () => {
    keepCopies();
    const res = await request(loadApp().app).get('/hip3/events?dex=cash');
    expect(res.status).toBe(200);
    const data = hip3EventsSchema.parse(res.body.data);
    expect(data.events).toMatchObject({ status: 'ok', data: { matching: 0, rows: [] } });
  });

  it('is 404 HIP3_DEX_UNKNOWN for a code the registry does not hold, and reads no view for it', async () => {
    keepCopies();
    const res = await request(loadApp().app).get('/hip3/events?dex=nope');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_DEX_UNKNOWN' });
  });

  it('is 400 for a kind that is not one of the list, a repeated parameter and an empty one', async () => {
    keepCopies();
    const { app } = loadApp();
    for (const query of ['kind=nope', 'kind=', 'kind=cap_changed&kind=leverage', 'dex=xyz&dex=io', 'dex=', 'kind=DEX_HALTED']) {
      const res = await request(app).get(`/hip3/events?${query}`);
      expect([query, res.status]).toEqual([query, 400]);
    }
  });

  it('answers 304 to a client that holds the ETag, and a new ETag for another filter', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/hip3/events');
    const again = await request(app).get('/hip3/events').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    const other = await request(app).get('/hip3/events?dex=xyz').set('If-None-Match', first.headers.etag);
    expect(other.status).toBe(200);
    expect(other.headers.etag).not.toBe(first.headers.etag);
  });

  it('turns stale when the view was computed long ago, and when the tracker has not looked for a while, each with its reason', async () => {
    keepCopies();
    const { app } = loadApp();
    clock += 6 * 60_000;
    const old = hip3EventsSchema.parse((await request(app).get('/hip3/events')).body.data);
    expect(old.events).toMatchObject({ status: 'stale' });
    expect(old.events.reasons).toEqual(expect.arrayContaining([HIP3_REASON.EVENTS_STALE]));
    clock = RECORDED_AT;
    keepCopies({ view: syntheticEventsView({ lookedAt: RECORDED_AT - 15 * 60_000 }) });
    const blind = hip3EventsSchema.parse((await request(loadApp().app).get('/hip3/events')).body.data);
    expect(blind.events).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.EVENTS_NOT_LOOKING] });
  });

  it('is partial, and says the journal has not begun, before the tracker stored a first state', async () => {
    keepCopies({ view: syntheticEventsView({ rows: [], halts: {}, since: null, lookedAt: null }) });
    const data = hip3EventsSchema.parse((await request(loadApp().app).get('/hip3/events')).body.data);
    expect(data.events).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.EVENTS_NOT_STARTED], data: { since: null, matching: 0, rows: [] } });
  });

  it('is 503 HIP3_EVENTS_WARMING with Retry-After while the view has no value yet, and runs no query to get one', async () => {
    keepCopies({ view: null });
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/events');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'HIP3_EVENTS_WARMING' });
    expect(upstream).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
  });

  it('is 503 HIP3_EVENTS_DISABLED with HIP3_EVENTS_ENABLED=false, before anything is read', async () => {
    process.env.HIP3_EVENTS_ENABLED = 'false';
    keepCopies();
    const res = await request(loadApp().app).get('/hip3/events');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'HIP3_EVENTS_DISABLED' });
  });
});

describe('the halt date', () => {
  it('fills haltedSince of the Overview from the journal for the DEX it saw halted, and says why for the others', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/hip3/overview');
    expect(res.status).toBe(200);
    const rows = hip3OverviewSchema.parse(res.body.data).halted.data?.rows ?? [];
    expect(rows.length).toBeGreaterThan(1);
    const hyna = rows.find((row) => row.dex === 'hyna');
    expect(hyna).toMatchObject({ haltedSince: RECORDED_AT - 3 * 3_600_000, haltedSinceReason: null });
    for (const row of rows.filter((entry) => entry.dex !== 'hyna')) expect(row).toMatchObject({ haltedSince: null, haltedSinceReason: HIP3_REASON.HALTED_SINCE_NOT_SEEN });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('never guesses a date: without the view, with a journal that has not begun, or switched off, it is null with its reason', async () => {
    const cases: Array<[string, Parameters<typeof keepCopies>[0], string | undefined, string]> = [
      ['no view yet', { view: null }, undefined, HIP3_REASON.EVENTS_NO_COPY],
      ['not begun', { view: syntheticEventsView({ rows: [], halts: {}, since: null, lookedAt: null }) }, undefined, HIP3_REASON.EVENTS_NOT_STARTED],
      ['switched off', {}, 'false', HIP3_REASON.EVENTS_OFF],
    ];
    for (const [label, copies, off, reason] of cases) {
      if (off) process.env.HIP3_EVENTS_ENABLED = off;
      else delete process.env.HIP3_EVENTS_ENABLED;
      keepCopies(copies);
      const rows = hip3OverviewSchema.parse((await request(loadApp().app).get('/hip3/overview')).body.data).halted.data?.rows ?? [];
      expect([label, rows.length > 0, rows.every((row) => row.haltedSince === null && row.haltedSinceReason === reason)]).toEqual([label, true, true]);
    }
  });

  it('fills the identity of the DEX page for a halted DEX and leaves an active one without a date or a reason', async () => {
    keepCopies();
    const { app } = loadApp();
    const halted = hip3DexPageSchema.parse((await request(app).get('/hip3/dexs/hyna')).body.data).identity.data;
    expect(halted).toMatchObject({ status: 'halted', haltedSince: RECORDED_AT - 3 * 3_600_000, haltedSinceReason: null });
    const unseen = hip3DexPageSchema.parse((await request(app).get('/hip3/dexs/cash')).body.data).identity.data;
    expect(unseen).toMatchObject({ status: 'halted', haltedSince: null, haltedSinceReason: HIP3_REASON.HALTED_SINCE_NOT_SEEN });
    const active = hip3DexPageSchema.parse((await request(app).get('/hip3/dexs/xyz')).body.data).identity.data;
    expect(active).toMatchObject({ status: 'active', haltedSince: null, haltedSinceReason: null });
  });
});
