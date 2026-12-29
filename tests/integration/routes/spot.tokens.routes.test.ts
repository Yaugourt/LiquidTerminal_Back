/**
 * GET /spot/tokens through the real route and service. The only fakes: Redis (the copies the loops and pollers keep),
 * and spies that fail the test on any upstream call: a `fetch` that throws and the holder lists client.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { spotTokensAnswerSchema } from '../../../src/contracts/spot/tokens';
import { holderCheck, RAW, READ_AT, registry, tokenId } from '../../fixtures/spot/market';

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
const mockLists = jest.fn();
jest.mock('../../../src/clients/hypurrscan/tokenHolders.client', () => ({ HypurrscanTokenHoldersClient: { getInstance: () => ({ getTokenLists: mockLists }) } }));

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

describe('GET /spot/tokens', () => {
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
    mockLists.mockClear();
    jest.spyOn(Date, 'now').mockReturnValue(READ_AT + 5_000);
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    global.fetch = realFetch;
  });

  const keepMarket = (): void => {
    mockStore.set('spot:raw_data', JSON.stringify(RAW));
    mockStore.set('spot:raw_data:updated_at', String(READ_AT));
  };

  it('answers from the copies, with an ETag, without a call nor a write', async () => {
    keepMarket();
    mockStore.set('spot:token-registry:v1', JSON.stringify(registry()));
    mockStore.set('spot:holder-checks:v1', JSON.stringify({ tokens: { [tokenId(150)]: holderCheck() } }));
    const app = loadApp();
    const res = await request(app).get('/spot/tokens');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(() => spotTokensAnswerSchema.parse(res.body.data)).not.toThrow();
    expect(res.body.data.tokens.data.rows).toHaveLength(8);
    expect(res.body.data.tokens.data.rows[0]).toMatchObject({ name: 'HYPE', marketCap: 6_000 });

    const again = await request(app).get('/spot/tokens').set('If-None-Match', res.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockLists).not.toHaveBeenCalled();
    expect(mockWrites).toEqual([]);
  });

  it('answers with the market alone, the other blocks saying what is missing', async () => {
    keepMarket();
    const res = await request(loadApp()).get('/spot/tokens');
    expect(res.status).toBe(200);
    expect(res.body.data.bridged).toMatchObject({ status: 'unavailable', data: null, reasons: ['SPOT_PAIRS_UNPRICED', 'SPOT_DEPLOYERS_UNREAD'] });
    expect(res.body.data.tokens.status).toBe('partial');
    expect(mockLists).not.toHaveBeenCalled();
    expect(mockWrites).toEqual([]);
  });

  it('answers 503 with Retry-After while there is nothing to show', async () => {
    const res = await request(loadApp()).get('/spot/tokens');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('SPOT_TOKENS_UNAVAILABLE');
  });

  it('answers 503 when the section is switched off', async () => {
    process.env.SPOT_ENABLED = 'false';
    keepMarket();
    const res = await request(loadApp()).get('/spot/tokens');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SPOT_DISABLED');
  });

  it('ignores a query string: the same answer and ETag', async () => {
    keepMarket();
    const app = loadApp();
    const plain = await request(app).get('/spot/tokens');
    const asked = await request(app).get('/spot/tokens?page=2');
    expect(asked.status).toBe(200);
    expect(asked.headers.etag).toBe(plain.headers.etag);
  });
});
