/**
 * GET /hip4/activity and /hip4/activity/history through the real router and services. The only fakes: Redis (the copies
 * the markets loop, the spot poller and the two series views keep), a `fetch` and HTTP clients that throw, a database
 * that throws and the live fills: they prove that a request starts no upstream call, no query and no write.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { hip4ActivityHistorySchema, hip4ActivitySchema } from '../../../src/contracts/hip4/activity';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { HIP4_ANALYTICS_1D_VIEW_KEY, HIP4_ANALYTICS_1H_VIEW_KEY, HIP4_DAY_MS, HIP4_HOUR_MS, HIP4_MARKETS_KEY, HIP4_SPOT_RAW_AT_KEY, HIP4_SPOT_RAW_KEY } from '../../../src/constants/hip4';
import { readHip4Series } from '../../../src/services/hip4/hip4.analytics';
import daily from '../../fixtures/hip4/analytics1d-1207.json';
import hourly from '../../fixtures/hip4/analytics1h-1207.json';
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
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string) => {
      mockSets.push(key);
    },
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    isHealthy: () => true,
    getClient: () => ({
      get: async (key: string) => mockStore.get(key) ?? null,
      set: async (key: string) => {
        mockSets.push(key);
      },
    }),
  },
}));

/** After both series were read, so that they are a few minutes old. */
const CLOCK = Date.UTC(2026, 11, 7, 20, 50);
const SERIES_AT = CLOCK - 5 * 60_000;
let clock = CLOCK;

function keepCopies(o: { markets?: boolean; contexts?: boolean; daily?: boolean; hourly?: boolean; seriesAt?: number } = {}): void {
  const { markets = true, contexts = true, seriesAt = SERIES_AT } = o;
  mockStore.clear();
  mockSets.length = 0;
  mockQueries.length = 0;
  if (markets) mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(recordedCopy({ at: CLOCK - 30_000 })));
  if (contexts) {
    mockStore.set(HIP4_SPOT_RAW_KEY, RECORDED_SPOT_RAW);
    mockStore.set(HIP4_SPOT_RAW_AT_KEY, String(CLOCK - 5_000));
  }
  for (const [on, key, rows, bucketMs] of [
    [o.daily ?? true, HIP4_ANALYTICS_1D_VIEW_KEY, daily.data, HIP4_DAY_MS],
    [o.hourly ?? true, HIP4_ANALYTICS_1H_VIEW_KEY, hourly.data, HIP4_HOUR_MS],
  ] as const) {
    if (on) mockStore.set(`${key}:swr`, JSON.stringify({ at: seriesAt, value: readHip4Series(rows, bucketMs, seriesAt) }));
  }
}

/** The app with fresh services; the live fills are on and have counted nothing yet. */
function loadApp(): { app: express.Express; upstream: jest.Mock } {
  jest.resetModules();
  const upstream = jest.fn(() => {
    throw new Error('an upstream was called from a request');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream);
  jest.spyOn(BaseApiService.prototype, 'get').mockImplementation(upstream);
  const { HypeDexerHip4Client } = require('../../../src/clients/hypedexer/rest/hip4/hip4.client') as typeof import('../../../src/clients/hypedexer/rest/hip4/hip4.client');
  jest.spyOn(HypeDexerHip4Client.prototype, 'getAnalyticsPage').mockImplementation(upstream);
  const { Hip4FillsFeedService } = require('../../../src/services/hip4/hip4.fills-feed.service') as typeof import('../../../src/services/hip4/hip4.fills-feed.service');
  jest.spyOn(Hip4FillsFeedService.prototype, 'isOn').mockReturnValue(true);
  const app = express();
  app.use('/hip4', (require('../../../src/routes/hip4/hip4.routes') as typeof import('../../../src/routes/hip4/hip4.routes')).default);
  return { app, upstream };
}

beforeEach(() => {
  clock = CLOCK;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  delete process.env.HIP4_ENABLED;
  delete process.env.HIP4_ANALYTICS_ENABLED;
  jest.restoreAllMocks();
});

describe.each([
  ['/hip4/activity', 'hip4-activity', hip4ActivitySchema, ['glance', 'where', 'mostTraded']],
  ['/hip4/activity/history', 'hip4-activity-history', hip4ActivityHistorySchema, ['days', 'hours']],
] as const)('GET %s', (path, prefix, schema, served) => {
  it('serves the contract with the cache headers, and starts no upstream call, query or write', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get(path);
    expect(res.status).toBe(200);
    const data = schema.parse(res.body.data) as unknown as Record<string, { status: string }>;
    for (const name of served) expect([name, data[name].status]).toEqual([name, 'ok']);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(new RegExp(`^W/"${prefix}-[0-9a-f]{16}"$`));
    expect(upstream).not.toHaveBeenCalled();
    expect(mockQueries).toEqual([]);
    expect(mockSets).toEqual([]);
  });

  it('answers 304 to a client that holds the ETag, and takes no parameter', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get(path);
    clock += 30_000;
    const again = await request(app).get(path).set('If-None-Match', first.headers.etag);
    expect([again.status, again.text]).toEqual([304, '']);
    const extra = await request(app).get(`${path}?days=7`);
    expect([extra.status, extra.headers.etag]).toEqual([200, first.headers.etag]);
  });

  it('answers 503 with Retry-After while it has nothing', async () => {
    keepCopies({ markets: false, contexts: false, daily: false, hourly: false });
    const { app, upstream } = loadApp();
    const none = await request(app).get(path);
    expect([none.status, none.headers['retry-after'], none.body.code]).toEqual([503, '5', `${prefix.toUpperCase().replace(/-/g, '_')}_UNAVAILABLE`]);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('is off with the section', async () => {
    process.env.HIP4_ENABLED = 'false';
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get(path);
    expect([res.status, res.body.code]).toEqual([503, 'HIP4_DISABLED']);
  });
});

describe('with a part missing', () => {
  it('serves the tab without the series, and says the reason', async () => {
    keepCopies({ daily: false, hourly: false });
    const { app } = loadApp();
    const live = hip4ActivitySchema.parse((await request(app).get('/hip4/activity')).body.data);
    expect([live.glance.status, live.glance.reasons, live.where.status]).toEqual(['unavailable', [HIP4_REASON.ANALYTICS_NO_COPY], 'ok']);
    expect((await request(app).get('/hip4/activity/history')).status).toBe(503);
  });

  it('serves the glance and the history without the market list', async () => {
    keepCopies({ markets: false, contexts: false });
    const { app } = loadApp();
    const live = hip4ActivitySchema.parse((await request(app).get('/hip4/activity')).body.data);
    expect([live.glance.status, live.where.status, live.mostTraded.status, live.sizes.status]).toEqual(['ok', 'unavailable', 'unavailable', 'unavailable']);
    expect(live.sizes.reasons).toEqual([HIP4_REASON.SIZES_NOT_STARTED]);
    expect((await request(app).get('/hip4/activity/history')).status).toBe(200);
  });

  it('serves the days without the hours', async () => {
    keepCopies({ hourly: false });
    const { app } = loadApp();
    const history = hip4ActivityHistorySchema.parse((await request(app).get('/hip4/activity/history')).body.data);
    expect([history.days.status, history.hours.status]).toEqual(['ok', 'unavailable']);
  });

  it('with the provider switched off, keeps its figures out and serves the rest', async () => {
    process.env.HIP4_ANALYTICS_ENABLED = 'false';
    keepCopies();
    const { app } = loadApp();
    const live = hip4ActivitySchema.parse((await request(app).get('/hip4/activity')).body.data);
    expect([live.glance.reasons, live.where.status]).toEqual([[HIP4_REASON.ANALYTICS_OFF], 'ok']);
    expect((await request(app).get('/hip4/activity/history')).status).toBe(503);
  });

  it('serves old copies as stale, never as nothing', async () => {
    keepCopies({ seriesAt: CLOCK - 4 * HIP4_HOUR_MS });
    const { app } = loadApp();
    const history = hip4ActivityHistorySchema.parse((await request(app).get('/hip4/activity/history')).body.data);
    expect([history.days.status, history.hours.status]).toEqual(['stale', 'stale']);
  });
});

it('serves the history as soon as the scheduler has computed the series, after a 503', async () => {
  keepCopies({ daily: false, hourly: false });
  const { app } = loadApp();
  expect((await request(app).get('/hip4/activity/history')).status).toBe(503);
  const { HypeDexerHip4Client } = require('../../../src/clients/hypedexer/rest/hip4/hip4.client') as typeof import('../../../src/clients/hypedexer/rest/hip4/hip4.client');
  jest.spyOn(HypeDexerHip4Client.prototype, 'getAnalyticsPage').mockImplementation(async ({ interval }) => (interval === '1d' ? daily : hourly));
  const { viewScheduler } = require('../../../src/core/viewScheduler') as typeof import('../../../src/core/viewScheduler');
  const { Hip4AnalyticsService } = require('../../../src/services/hip4/hip4.analytics.service') as typeof import('../../../src/services/hip4/hip4.analytics.service');
  const views = Hip4AnalyticsService.getInstance().views();
  await viewScheduler.refresh(views.daily);
  await viewScheduler.refresh(views.hourly);
  clock += 30_000;
  const history = hip4ActivityHistorySchema.parse((await request(app).get('/hip4/activity/history')).body.data);
  expect([history.days.status, history.hours.status, history.days.data!.points.length]).toEqual(['ok', 'ok', 219]);
});

it('the Overview keeps its activity block as it was', async () => {
  keepCopies();
  clock = RECORDED_AT;
  mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(recordedCopy()));
  mockStore.set(HIP4_SPOT_RAW_AT_KEY, String(RECORDED_SPOT_AT));
  const { app } = loadApp();
  const res = await request(app).get('/hip4/overview');
  expect(res.body.data.activity).toMatchObject({ status: 'unavailable', data: null });
});
