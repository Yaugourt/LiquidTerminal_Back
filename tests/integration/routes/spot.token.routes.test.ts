/**
 * GET /spot/token/:index and its candles through the real route and services. The only fakes: Redis (the copies the
 * loops and pollers keep), and spies that fail the test on any upstream call: a `fetch` that throws, the two candle
 * reads, the holder lists client and the token details read.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { spotTokenCandlesSchema, spotTokenPageSchema } from '../../../src/contracts/spot/token';
import { holderCheck, READ_AT, registry, tokenId } from '../../fixtures/spot/market';
import { details, perpCopy, PRICED_RAW as RAW } from '../../fixtures/spot/token';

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
const mockUpstream = jest.fn();
jest.mock('../../../src/clients/hypurrscan/tokenHolders.client', () => ({ HypurrscanTokenHoldersClient: { getInstance: () => ({ getTokenLists: mockUpstream }) } }));
jest.mock('../../../src/clients/hypedexer/rest/info/info.client', () => ({
  ...jest.requireActual('../../../src/clients/hypedexer/rest/info/info.client'),
  HypeDexerInfoClient: { getInstance: () => ({ candleSnapshot: mockUpstream }) },
}));
jest.mock('../../../src/clients/hyperliquid/perp/perp.series.client', () => ({ HyperliquidSeriesClient: { getInstance: () => ({ candleSnapshot: mockUpstream }) } }));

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

describe('GET /spot/token', () => {
  const realFetch = global.fetch;
  const fetchMock = jest.fn(async () => {
    throw new Error('a request started an upstream call');
  });
  const NOW = READ_AT + 5_000;

  beforeAll(() => {
    global.fetch = fetchMock as unknown as typeof fetch;
    // The provider's clients are built when the modules load; they are never called.
    process.env.HL_INDEXER_API_KEY ??= 'test-only';
  });

  beforeEach(() => {
    delete process.env.SPOT_ENABLED;
    mockStore.clear();
    mockWrites.length = 0;
    fetchMock.mockClear();
    mockUpstream.mockClear();
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    global.fetch = realFetch;
  });

  const keepMarket = (): void => {
    mockStore.set('spot:raw_data', JSON.stringify(RAW));
    mockStore.set('spot:raw_data:updated_at', String(READ_AT));
  };

  const keepAll = (): void => {
    keepMarket();
    mockStore.set('spot:token-registry:v1', JSON.stringify(registry()));
    mockStore.set('spot:holder-checks:v1', JSON.stringify({ tokens: { [tokenId(150)]: holderCheck() } }));
    mockStore.set(`spot:token-details:${tokenId(150)}`, JSON.stringify({ value: { details: details() }, fetchedAt: NOW - 1_000 }));
    const perp = perpCopy(NOW - 2_000);
    mockStore.set('perp:raw_data', JSON.stringify(perp.contexts));
    mockStore.set('perp:raw_data:updated_at', String(perp.at));
  };

  const expectNothingAsked = (): void => {
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockUpstream).not.toHaveBeenCalled();
    expect(mockWrites).toEqual([]);
  };

  it('answers from the copies, with an ETag, without a call nor a write', async () => {
    keepAll();
    const app = loadApp();
    const res = await request(app).get('/spot/token/150');
    expect(res.status).toBe(200);
    expect(() => spotTokenPageSchema.parse(res.body.data)).not.toThrow();
    expect(res.body.data.head.data).toMatchObject({ token: { name: 'HYPE' }, price: 20 });
    expect(res.body.data.supply).toMatchObject({ status: 'ok', data: { max: 1_000_000, detailsReadAt: NOW - 1_000 } });
    expect(res.body.data.perp.data.perp).toMatchObject({ coin: 'HYPE', maxLeverage: 10 });
    // No consumer of the live fills runs in this process: the trades say so.
    expect(res.body.data.trades.status).toBe('unavailable');

    const again = await request(app).get('/spot/token/150?page=2').set('If-None-Match', res.headers.etag);
    expect(again.status).toBe(304);
    expectNothingAsked();
  });

  it('answers the candles without reading them: asking only marks the pair', async () => {
    keepAll();
    const app = loadApp();
    for (const interval of ['', '&interval=1d']) {
      const res = await request(app).get(`/spot/token/150/candles?pair=@107${interval}`);
      expect(res.status).toBe(200);
      expect(() => spotTokenCandlesSchema.parse(res.body.data)).not.toThrow();
      expect(res.body.data.candles).toMatchObject({ status: 'unavailable', reasons: ['SPOT_CANDLES_NOT_READ'] });
    }
    expect((await request(app).get('/spot/token/1/candles?pair=PURR/USDC')).status).toBe(200);
    expectNothingAsked();
  });

  it('refuses a bad index or pair, and knows no token it does not list', async () => {
    keepAll();
    const app = loadApp();
    for (const path of ['/spot/token/HYPE', '/spot/token/-1', '/spot/token/1.5', '/spot/token/1234567']) expect([path, (await request(app).get(path)).status]).toEqual([path, 400]);
    for (const path of ['/spot/token/150/candles', '/spot/token/150/candles?pair=HYPE', '/spot/token/150/candles?pair=@107&interval=5m', '/spot/token/150/candles?pair=@107&from=0', '/spot/token/150/candles?pair=@107&pair=@207'])
      expect([path, (await request(app).get(path)).status]).toEqual([path, 400]);

    for (const index of [999, 360]) {
      const res = await request(app).get(`/spot/token/${index}`);
      expect([res.status, res.body.code]).toEqual([404, 'SPOT_TOKEN_UNKNOWN']);
    }
    expect((await request(app).get('/spot/token/360/candles?pair=@4')).body.code).toBe('SPOT_TOKEN_UNKNOWN');
    expect((await request(app).get('/spot/token/150/candles?pair=@142')).body.code).toBe('SPOT_PAIR_UNKNOWN');
    expectNothingAsked();
  });

  it('answers 503 with Retry-After while the market is not read', async () => {
    const res = await request(loadApp()).get('/spot/token/150');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('SPOT_TOKEN_UNAVAILABLE');
    expectNothingAsked();
  });

  it('answers 503 when the section is switched off', async () => {
    process.env.SPOT_ENABLED = 'false';
    keepAll();
    const res = await request(loadApp()).get('/spot/token/150');
    expect([res.status, res.body.code]).toEqual([503, 'SPOT_DISABLED']);
  });
});
