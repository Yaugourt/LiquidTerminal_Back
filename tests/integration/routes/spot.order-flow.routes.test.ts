/**
 * GET /spot/order-flow through the real route, service, TWAP view reader and view scheduler. The only fakes: Redis (the
 * market copy and the view's stored value), and a `fetch` and a TWAP source that throw, to fail the test on any upstream
 * call. The live fills are not started here: their blocks are the service's tests.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { spotOrderFlowSchema } from '../../../src/contracts/spot/order-flow';
import { NOW, RAW, READ_AT } from '../../fixtures/spot/market';
import { twapView } from '../../fixtures/spot/order-flow';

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
    isHealthy: () => true,
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string) => void mockWrites.push(key),
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    getClient: () => ({
      get: async (key: string) => mockStore.get(key) ?? null,
      set: async (key: string) => void mockWrites.push(key),
    }),
  },
}));
const mockSource = jest.fn(async () => {
  throw new Error('a request read the TWAP source');
});
jest.mock('../../../src/services/indexer/indexer-twaps.service', () => ({
  IndexerTwapsService: { getInstance: () => ({ getTwapSource: mockSource, getTwapSourceDeep: mockSource }) },
  PAGE: 500,
  MAX_PAGES: 12,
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

describe('GET /spot/order-flow', () => {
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
    delete process.env.PERPS_TWAP_ENABLED;
    mockStore.clear();
    mockWrites.length = 0;
    fetchMock.mockClear();
    mockSource.mockClear();
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    global.fetch = realFetch;
    delete process.env.PERPS_TWAP_ENABLED;
  });

  const keep = (): void => {
    mockStore.set('spot:raw_data', JSON.stringify(RAW));
    mockStore.set('spot:raw_data:updated_at', String(READ_AT));
    mockStore.set('perps:twap:v1:swr', JSON.stringify({ at: NOW - 10_000, value: twapView() }));
  };

  const untouched = (): void => {
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockSource).not.toHaveBeenCalled();
    expect(mockWrites).toEqual([]);
  };

  it('answers from the copies, with an ETag, without a call nor a write', async () => {
    keep();
    const app = loadApp();
    const res = await request(app).get('/spot/order-flow');
    expect(res.status).toBe(200);
    const data = spotOrderFlowSchema.parse(res.body.data);
    expect(data.summary.data!.orders).toBe(5);
    expect(data.statuses.data!.total.orders).toBe(9);
    expect(data.large.reasons).toContain('SPOT_FILLS_OFF');

    const again = await request(app).get('/spot/order-flow').set('If-None-Match', res.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    untouched();
  });

  it('says the TWAP view is switched off, and has nothing else to show without the live fills: 503', async () => {
    process.env.PERPS_TWAP_ENABLED = 'false';
    keep();
    const res = await request(loadApp()).get('/spot/order-flow');
    expect(res.status).toBe(503);
    untouched();
  });

  it('answers 503 with Retry-After while there is nothing to show', async () => {
    const res = await request(loadApp()).get('/spot/order-flow');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('SPOT_ORDER_FLOW_UNAVAILABLE');
    untouched();
  });

  it('answers 503 when the section is switched off', async () => {
    process.env.SPOT_ENABLED = 'false';
    keep();
    const res = await request(loadApp()).get('/spot/order-flow');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SPOT_DISABLED');
    untouched();
  });

  it('ignores a query string: the same answer and ETag', async () => {
    keep();
    const app = loadApp();
    const plain = await request(app).get('/spot/order-flow');
    const asked = await request(app).get('/spot/order-flow?pair=@107');
    expect(asked.status).toBe(200);
    expect(asked.headers.etag).toBe(plain.headers.etag);
  });
});
