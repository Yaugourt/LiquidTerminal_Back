/**
 * GET /spot/launches through the real route, service and feeds service. The only fakes: Redis (the copies the loops and
 * pollers keep) and a `fetch` that throws, to fail the test on any upstream call.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { spotLaunchesAnswerSchema } from '../../../src/contracts/spot/launches';
import { DAY, NOW, RAW, READ_AT, registry } from '../../fixtures/spot/market';

// The router also reads the hourly record of the books (`/book-hours`): these routes never touch a database.
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockStore = new Map<string, string>();
const mockWrites: string[] = [];
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string) => void mockWrites.push(key),
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
  },
}));

/** A fresh app, so that no memo of another case answers. */
function loadApp(): express.Express {
  let app!: express.Express;
  jest.isolateModules(() => {
    const routes = require('../../../src/routes/spot/spot.routes').default;
    app = express();
    app.use('/spot', routes);
  });
  return app;
}

describe('GET /spot/launches', () => {
  const realFetch = global.fetch;
  const fetchMock = jest.fn(async () => {
    throw new Error('a request started an upstream call');
  });

  beforeAll(() => {
    global.fetch = fetchMock as unknown as typeof fetch;
    // The provider's client is built when the books loop's module loads; it is never called.
    process.env.HL_INDEXER_API_KEY ??= 'test-only';
  });

  beforeEach(() => {
    delete process.env.SPOT_ENABLED;
    mockStore.clear();
    mockWrites.length = 0;
    fetchMock.mockClear();
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    global.fetch = realFetch;
  });

  const keepSales = (): void => {
    mockStore.set('hypurrscan:auctions', JSON.stringify([{ time: NOW - DAY, deployer: '0xab', name: 'NEWT', deployGas: '-500.0' }]));
    mockStore.set('hypurrscan:auctions:read_at', String(NOW - 10_000));
  };
  const keepAll = (): void => {
    mockStore.set('spot:raw_data', JSON.stringify(RAW));
    mockStore.set('spot:raw_data:updated_at', String(READ_AT));
    mockStore.set('spot:token-registry:v1', JSON.stringify(registry()));
    mockStore.set('spot:deploy:state', JSON.stringify({ states: [], gasAuction: { startTimeSeconds: (NOW - 3_600_000) / 1000, durationSeconds: 111_600, startGas: '500.0', currentGas: '500.0', endGas: null } }));
    mockStore.set('spot:deploy:state:read_at', String(NOW - 3_000));
    keepSales();
    // The copy `GET /explorer/deploys` keeps, fetched hours ago and long expired.
    const refused = { time: NOW - DAY, user: '0xab', action: { type: 'spotDeploy', registerToken2: {} }, block: 1, hash: '0x1', error: 'Gas auction completed. Try again later.' };
    mockStore.set('hypurrscan:feed:deploys:last', JSON.stringify({ at: NOW - 6 * 3_600_000, ttl: 15, v: [refused] }));
  };

  it('answers from the copies, with an ETag, without a call nor a write', async () => {
    keepAll();
    const app = loadApp();
    const res = await request(app).get('/spot/launches');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(() => spotLaunchesAnswerSchema.parse(res.body.data)).not.toThrow();
    expect(res.body.data.sales.data.rows).toHaveLength(1);
    expect(res.body.data.refused).toMatchObject({ status: 'stale', readAt: NOW - 6 * 3_600_000, data: { attempts: 1, refused: 1 } });

    const again = await request(app).get('/spot/launches').set('If-None-Match', res.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockWrites).toEqual([]);
  });

  it('answers with the list of sales alone, and asks nobody for the deploy actions', async () => {
    keepSales();
    const res = await request(loadApp()).get('/spot/launches');
    expect(res.status).toBe(200);
    expect(res.body.data.paid.status).toBe('ok');
    expect(res.body.data.auction).toMatchObject({ status: 'unavailable', data: null });
    expect(res.body.data.refused).toMatchObject({ status: 'unavailable', data: null, reasons: ['SPOT_DEPLOY_ACTIONS_NO_COPY'] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockWrites).toEqual([]);
  });

  it('answers 503 with Retry-After while there is nothing to show', async () => {
    const res = await request(loadApp()).get('/spot/launches');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('SPOT_LAUNCHES_UNAVAILABLE');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 503 when the section is switched off', async () => {
    process.env.SPOT_ENABLED = 'false';
    keepAll();
    const res = await request(loadApp()).get('/spot/launches');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SPOT_DISABLED');
  });

  it('ignores a query string: the same answer and ETag', async () => {
    keepAll();
    const app = loadApp();
    const plain = await request(app).get('/spot/launches');
    const asked = await request(app).get('/spot/launches?era=usdc');
    expect(asked.status).toBe(200);
    expect(asked.headers.etag).toBe(plain.headers.etag);
  });
});
