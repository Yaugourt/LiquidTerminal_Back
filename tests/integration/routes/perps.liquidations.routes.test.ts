/**
 * GET /perps/liquidations and GET /perps/liquidations/market, and the `coin` filter of the historical
 * liquidation routes, through the real routes and services. The only fakes: Redis (the copies the
 * scheduler keeps, and the cache of the market route), the repository (our database) and the two
 * historical services behind the old routes. A request must never query the database for the tab's
 * figures, never call an upstream, and never create a cache key for a market that does not exist.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { perpsLiquidationsSchema, perpsMarketLiquidationsSchema } from '../../../src/contracts/perps/liquidations';
import { liquidationsMarketKey, liquidationsViewKey, LIQUIDATIONS_COINS_VIEW_KEY } from '../../../src/constants/perps.liquidations';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { viewStoreEntry } from '../../fixtures/perps/order-cost-inputs';
import { PAGE_AT, pageView, recordedCoins } from '../../fixtures/perps/liquidations-page-inputs';

const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
jest.mock('../../../src/middleware/apiRateLimiter', () => ({
  marketRateLimiter: pass,
  passthroughRateLimiter: pass,
  indexerAddressQueryRateLimiter: pass,
}));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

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

/** Our database: the figures of the tab are never read through a request, a market is read at most once per copy. */
const mockReadMarket = jest.fn();
const mockReadPeriod = jest.fn();
/** The one other read a request may start: the time of the table's latest event, memoized. */
const mockReadQuality = jest.fn(async () => ({ futureRows: 0, futureVolumeUsd: 0, lastEventAt: Date.now() - 4_000 }));
jest.mock('../../../src/repositories/prisma/perps-liquidations.repository', () => ({
  PerpsLiquidationsRepository: class {
    readPeriod = mockReadPeriod;
    readQuality = mockReadQuality;
    readSeenCoins = mockReadPeriod;
    readMarket = mockReadMarket;
  },
}));

const mockGetStats = jest.fn();
const mockGetChart = jest.fn();
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({
  HistoricalStatsService: { getInstance: () => ({ getStats: (...args: unknown[]) => mockGetStats(...args) }) },
}));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({
  HistoricalChartService: { getInstance: () => ({ getChart: (...args: unknown[]) => mockGetChart(...args) }) },
}));
// The rest of the old routes' imports reach clients and sockets that are not under test here.
jest.mock('../../../src/services/liquidations/liquidations.service', () => ({ LiquidationsService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/liquidations/sse-manager.service', () => ({ SSEManagerService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/liquidations/liquidations.ingestion.service', () => ({ LiquidationsIngestionService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/liquidations/liquidations.backfill.service', () => ({ LiquidationsBackfillService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/liquidations/liquidations.ws.service', () => ({ LiquidationsWebSocketService: { getInstance: () => ({}) } }));
jest.mock('../../../src/websocket', () => ({ InternalWebSocketServer: { getInstance: () => ({}) } }));

let clock = PAGE_AT + 5_000;

function keepCopies(o: { periods?: boolean; coins?: boolean; markets?: boolean } = { periods: true, coins: true, markets: true }): void {
  mockStore.clear();
  mockSets.length = 0;
  if (o.markets) {
    mockStore.set('perp:raw_data', JSON.stringify(FULL_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 1_500));
    mockStore.set('hip3:universe', JSON.stringify({ ...FULL_HIP3, readAt: clock - 40_000, liveAt: clock - 12_000, comparison: null }));
  }
  if (o.periods) {
    for (const period of ['1h', '24h', '7d', '30d'] as const) {
      const [key, value] = viewStoreEntry(liquidationsViewKey(period), PAGE_AT, pageView(period));
      mockStore.set(key, value);
    }
  }
  if (o.coins) {
    const [key, value] = viewStoreEntry(LIQUIDATIONS_COINS_VIEW_KEY, PAGE_AT, ['BTC', 'xyz:OLD']);
    mockStore.set(key, value);
  }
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
  app.use('/perps', (require('../../../src/routes/perps/perps.routes') as typeof import('../../../src/routes/perps/perps.routes')).default);
  app.use('/liquidations', (require('../../../src/routes/liquidations/liquidations.routes') as typeof import('../../../src/routes/liquidations/liquidations.routes')).default);
  return { app, upstream };
}

const marketRows = () => ({
  coin: recordedCoins().find((c) => c.coin === 'BTC') ?? null,
  buckets: [],
  top: [],
});

beforeEach(() => {
  clock = PAGE_AT + 5_000;
  mockReadMarket.mockReset().mockImplementation(async () => marketRows());
  mockReadPeriod.mockReset().mockImplementation(async () => {
    throw new Error('the database was queried from a request');
  });
  mockGetStats.mockReset().mockResolvedValue({ stats: {}, metadata: {} });
  mockGetChart.mockReset().mockResolvedValue({ data: [], metadata: {} });
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /perps/liquidations', () => {
  it('serves the answer of the period and scope from the copy, as the contract says, with no query and no upstream', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/liquidations?period=24h&scope=hip3');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = perpsLiquidationsSchema.parse(res.body.data);
    expect(data).toMatchObject({ period: '24h', scope: 'hip3', updatedAt: clock });
    expect(data.totals.status).toBe('ok');
    expect(data.byMarket.data!.rows.every((row) => row.dex !== null)).toBe(true);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(upstream).not.toHaveBeenCalled();
    expect(mockReadPeriod).not.toHaveBeenCalled();
  });

  it('defaults to the 24 h period and every market', async () => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidations');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ period: '24h', scope: 'all' });
  });

  it('gives an ETag and answers 304 with no body to a client that already has it', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/liquidations?period=7d');
    expect(first.headers.etag).toBe(`W/"perps-liquidations-7d-all-${PAGE_AT}"`);
    const again = await request(app).get('/perps/liquidations?period=7d').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    // Another scope or period is another ETag.
    const other = await request(app).get('/perps/liquidations?period=7d&scope=native').set('If-None-Match', first.headers.etag);
    expect(other.status).toBe(200);
    expect(other.headers.etag).not.toBe(first.headers.etag);
  });

  it('serves each of the twelve combinations', async () => {
    keepCopies();
    const { app } = loadApp();
    for (const period of ['1h', '24h', '7d', '30d']) {
      for (const scope of ['all', 'native', 'hip3']) {
        const res = await request(app).get(`/perps/liquidations?period=${period}&scope=${scope}`);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ period, scope });
      }
    }
  });

  it.each(['period=2h', 'period=24H', 'scope=spot', 'scope=', 'period=24h&scope=ALL', 'period=24h&period=7d'])('answers 400 to %s', async (query) => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get(`/perps/liquidations?${query}`);
    expect(res.status).toBe(400);
  });

  it('answers 503 with Retry-After before the first copy of the period', async () => {
    keepCopies({ periods: false, coins: false, markets: true });
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidations?period=30d');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'PERPS_LIQUIDATIONS_UNAVAILABLE' });
  });

  it('says a copy that is too old is stale instead of hiding it', async () => {
    keepCopies();
    clock = PAGE_AT + 3 * 60_000;
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidations?period=24h');
    expect(res.status).toBe(200);
    expect(res.body.data.totals.status).toBe('stale');
    expect(res.headers.etag).toBe(`W/"perps-liquidations-24h-all-${PAGE_AT}-stale"`);
  });
});

describe('GET /perps/liquidations/market', () => {
  it('reads the market once, keeps the copy, and serves it as the contract says', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/liquidations/market?market=BTC&window=7d');
    expect(res.status).toBe(200);
    const data = perpsMarketLiquidationsSchema.parse(res.body.data);
    expect(data).toMatchObject({ market: 'BTC', window: '7d' });
    expect(data.totals.data!.events).toBeGreaterThan(0);
    expect(mockSets).toEqual([liquidationsMarketKey('7d', 'BTC')]);
    expect(upstream).not.toHaveBeenCalled();

    const etag = res.headers.etag;
    expect(etag).toBe(`W/"perps-liquidations-market-7d-BTC-${clock}"`);
    const again = await request(app).get('/perps/liquidations/market?market=btc&window=7d').set('If-None-Match', etag);
    expect(again.status).toBe(304);
    expect(mockReadMarket).toHaveBeenCalledTimes(1);
  });

  it('defaults to 24 h and answers for a delisted market the table still holds', async () => {
    keepCopies();
    mockReadMarket.mockResolvedValue({ coin: null, buckets: [], top: [] });
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidations/market?market=xyz:OLD');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ market: 'xyz:OLD', window: '24h' });
    expect(res.body.data.totals.data).toMatchObject({ events: 0, volumeUsd: 0 });
  });

  it('answers 404 to a market that does not exist and creates no cache key and no query', async () => {
    keepCopies();
    const { app } = loadApp();
    for (const market of ['NOPE', 'xyz:NOPE', 'btcc', '@9999']) {
      const res = await request(app).get(`/perps/liquidations/market?market=${encodeURIComponent(market)}&window=30d`);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('PERPS_MARKET_UNKNOWN');
    }
    expect(mockSets).toEqual([]);
    expect(mockReadMarket).not.toHaveBeenCalled();
  });

  it.each(['', 'market=', 'market=BTC&window=1h', 'market=BTC&window=90d', 'market=BT%00C', `market=${'A'.repeat(200)}`, 'market=a%20b', 'market=BTC&market=ETH'])(
    'answers 400 to %s',
    async (query) => {
      keepCopies();
      const { app } = loadApp();
      const res = await request(app).get(`/perps/liquidations/market?${query}`);
      expect(res.status).toBe(400);
      expect(mockSets).toEqual([]);
    }
  );

  it('answers 503 while there is no market list to check against', async () => {
    keepCopies({ periods: true, coins: false, markets: false });
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidations/market?market=BTC');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBeDefined();
    expect(mockReadMarket).not.toHaveBeenCalled();
  });

  it('answers 503 when the query fails and no copy is kept', async () => {
    keepCopies();
    mockReadMarket.mockRejectedValue(new Error('canceling statement due to statement timeout'));
    const { app } = loadApp();
    const res = await request(app).get('/perps/liquidations/market?market=BTC');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('PERPS_MARKET_LIQUIDATIONS_UNAVAILABLE');
  });
});

describe('the coin filter of the historical routes', () => {
  it('lets a known market through, and asks the service for it', async () => {
    keepCopies();
    const { app } = loadApp();
    const stats = await request(app).get('/liquidations/historical/stats?period=24h&coin=BTC');
    expect(stats.status).toBe(200);
    expect(mockGetStats).toHaveBeenCalledWith('24h', 'BTC');
    const chart = await request(app).get('/liquidations/historical/chart?period=24h&coin=xyz:OLD');
    expect(chart.status).toBe(200);
    expect(mockGetChart).toHaveBeenCalledWith('24h', 'xyz:OLD');
  });

  it('still accepts no coin, or an empty one, as no filter', async () => {
    keepCopies();
    const { app } = loadApp();
    expect((await request(app).get('/liquidations/historical/stats?period=24h')).status).toBe(200);
    expect(mockGetStats).toHaveBeenLastCalledWith('24h', undefined);
    expect((await request(app).get('/liquidations/historical/stats?period=24h&coin=')).status).toBe(200);
    expect(mockGetStats).toHaveBeenLastCalledWith('24h', undefined);
  });

  it('answers 400 to a coin that is not a known market, before the service sees it', async () => {
    keepCopies();
    const { app } = loadApp();
    for (const coin of ['NOPE', 'btc', 'a'.repeat(300), 'BT%00C', 'x y']) {
      expect((await request(app).get(`/liquidations/historical/stats?period=24h&coin=${coin}`)).status).toBe(400);
      expect((await request(app).get(`/liquidations/historical/chart?period=24h&coin=${coin}`)).status).toBe(400);
    }
    // A repeated parameter is an array, not a market.
    expect((await request(app).get('/liquidations/historical/stats?period=24h&coin=BTC&coin=ETH')).status).toBe(400);
    expect(mockGetStats).not.toHaveBeenCalled();
    expect(mockGetChart).not.toHaveBeenCalled();
  });

  it('answers 503 for a coin while no market list exists, and still serves the unfiltered figures', async () => {
    keepCopies({ periods: false, coins: false, markets: false });
    const { app } = loadApp();
    const res = await request(app).get('/liquidations/historical/stats?period=24h&coin=BTC');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect((await request(app).get('/liquidations/historical/stats?period=24h')).status).toBe(200);
  });
});
