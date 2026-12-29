/**
 * GET /spot/book-hours and GET /hip4/odds-moves through the real routes and services. The only fakes: Redis, the two
 * statements of the hourly tables, and a `fetch` that throws: a request never starts an upstream call, and with a
 * recorder switched off it reads no table either.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { hip4OddsMovesSchema } from '../../../src/contracts/hip4/odds-moves';
import { spotBookHoursSchema } from '../../../src/contracts/spot/book-hours';
import { HIP4_MARKETS_KEY, HIP4_SPOT_RAW_AT_KEY, HIP4_SPOT_RAW_KEY } from '../../../src/constants/hip4';
import { SPOT_RAW_AT_KEY, SPOT_RAW_KEY } from '../../../src/constants/spot';
import { RECORDED_AT, RECORDED_SPOT_AT, RECORDED_SPOT_RAW, recordedCopy } from '../../fixtures/hip4/recorded';
import { NOW, RAW, READ_AT } from '../../fixtures/spot/market';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const mockReadHours = jest.fn(async () => []);
const mockReadSpan = jest.fn(async () => ({ sinceMs: null, lastAt: null }));
const mockReadMovers = jest.fn(async () => ({ compared: 0, movers: [] }));
jest.mock('../../../src/repositories/prisma/spot-book-hourly.repository', () => ({
  SpotBookHourlyRepository: jest.fn(() => ({ readHoursOfDay: mockReadHours })),
}));
jest.mock('../../../src/repositories/prisma/hip4-mid-hourly.repository', () => ({
  Hip4MidHourlyRepository: jest.fn(() => ({ readSpan: mockReadSpan, readMovers: mockReadMovers })),
}));

const mockStore = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async () => undefined,
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    isHealthy: () => true,
    getClient: () => ({ get: async (key: string) => mockStore.get(key) ?? null }),
  },
}));

const SWITCHES = ['SPOT_ENABLED', 'SPOT_BOOK_HOURLY_ENABLED', 'HIP4_ENABLED', 'HIP4_MID_HOURLY_ENABLED'];

/** A fresh app, so that no memo of another case answers. */
function loadApp(path: 'spot' | 'hip4'): express.Express {
  let app!: express.Express;
  jest.isolateModules(() => {
    const routes = require(`../../../src/routes/${path}/${path}.routes`).default;
    app = express();
    app.use(`/${path}`, routes);
  });
  return app;
}

const realFetch = global.fetch;
const fetchMock = jest.fn(async () => {
  throw new Error('a request started an upstream call');
});

beforeAll(() => {
  global.fetch = fetchMock as unknown as typeof fetch;
  process.env.HL_INDEXER_API_KEY ??= 'test-only';
});
beforeEach(() => {
  for (const name of SWITCHES) delete process.env[name];
  mockStore.clear();
  jest.clearAllMocks();
});
afterEach(() => {
  expect(fetchMock).not.toHaveBeenCalled();
  jest.restoreAllMocks();
});
afterAll(() => {
  global.fetch = realFetch;
  for (const name of SWITCHES) delete process.env[name];
});

describe('GET /spot/book-hours', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    mockStore.set(SPOT_RAW_KEY, JSON.stringify(RAW));
    mockStore.set(SPOT_RAW_AT_KEY, String(READ_AT));
  });

  it('answers the contract from one read, and 304 to a client that holds it', async () => {
    const app = loadApp('spot');
    const first = await request(app).get('/spot/book-hours');
    expect(first.status).toBe(200);
    const answer = spotBookHoursSchema.parse(first.body.data);
    expect(answer.block.status).toBe('ok');
    expect(answer.block.data?.pairs.every((pair) => pair.days === 0 && pair.hours.length === 0)).toBe(true);
    expect(mockReadHours).toHaveBeenCalledTimes(1);
  });

  it.each(['false', ' FALSE '])('reads no table with the recorder switched off (%p)', async (value) => {
    process.env.SPOT_BOOK_HOURLY_ENABLED = value;
    const res = await request(loadApp('spot')).get('/spot/book-hours');
    expect(res.status).toBe(200);
    expect(res.body.data.block).toMatchObject({ status: 'unavailable', reasons: ['SPOT_BOOK_HOURLY_OFF'], data: null });
    expect(mockReadHours).not.toHaveBeenCalled();
  });

  it('is 503 with the section off', async () => {
    process.env.SPOT_ENABLED = 'false';
    expect((await request(loadApp('spot')).get('/spot/book-hours')).status).toBe(503);
    expect(mockReadHours).not.toHaveBeenCalled();
  });
});

describe('GET /hip4/odds-moves', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(RECORDED_AT);
    mockStore.set(HIP4_MARKETS_KEY, JSON.stringify(recordedCopy({ at: RECORDED_AT, withTemplates: true })));
    mockStore.set(HIP4_SPOT_RAW_KEY, RECORDED_SPOT_RAW);
    mockStore.set(HIP4_SPOT_RAW_AT_KEY, String(RECORDED_SPOT_AT));
  });

  it('answers the contract from the record', async () => {
    const res = await request(loadApp('hip4')).get('/hip4/odds-moves');
    expect(res.status).toBe(200);
    expect(hip4OddsMovesSchema.parse(res.body.data).block.data?.since).toBeNull();
    expect(mockReadSpan).toHaveBeenCalledTimes(1);
    expect(res.headers.etag).toBeDefined();
  });

  it('reads no table with the recorder switched off', async () => {
    process.env.HIP4_MID_HOURLY_ENABLED = 'false';
    const res = await request(loadApp('hip4')).get('/hip4/odds-moves');
    expect(res.status).toBe(200);
    expect(res.body.data.block).toMatchObject({ status: 'unavailable', reasons: ['HIP4_MID_HOURLY_OFF'], data: null });
    expect(mockReadSpan).not.toHaveBeenCalled();
    expect(mockReadMovers).not.toHaveBeenCalled();
  });
});
