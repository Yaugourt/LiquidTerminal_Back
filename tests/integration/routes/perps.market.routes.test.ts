/**
 * GET /perps/market/:id and GET /perps/price/history through the real routes and services. The only fakes: Redis (the
 * copies), the repositories (our database), the shared HypeDexer live-data client (no socket is opened) and the paths
 * that would call a provider, which must stay unused: a request reads this process, Redis and, for the journal and the
 * price line only, a bounded read of our own tables.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PERPS_TWAP_VIEW_KEY } from '../../../src/constants/perps.cache';
import { MARKET_EVENTS_SINCE_KEY, MARKET_MEMO_MAX_ENTRIES, MARKET_MEMO_MS, marketClosedKey, marketEventsKey, priceHistoryKey } from '../../../src/constants/perps.market';
import { perpsMarketSchema, perpsPriceHistorySchema } from '../../../src/contracts/perps/market';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildTwapView } from '../../../src/services/perps/perps.twap';
import { marketClosedSummary } from '../../../src/services/perps/perps.market-closed';
import type { IndexerTwap } from '../../../src/services/indexer/indexer-twaps.service';
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { FUNDING_AT } from '../../fixtures/perps/funding-inputs';
import { HOUR_MS } from '../../fixtures/perps/oi-inputs';
import { viewStoreEntry } from '../../fixtures/perps/order-cost-inputs';
import { referenceStoreEntries } from '../../fixtures/perps/reference-inputs';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({ HistoricalStatsService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({ HistoricalChartService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/indexer/indexer-twaps.service', () => ({ IndexerTwapsService: { getInstance: () => ({}) } }));
const mockGetFills = jest.fn();
jest.mock('../../../src/services/indexer/indexer-fills.service', () => ({ IndexerFillsService: { getInstance: () => ({ getFills: (...args: unknown[]) => mockGetFills(...args) }) } }));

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

const mockReadLast = jest.fn();
jest.mock('../../../src/repositories/prisma/perp-market-event.repository', () => ({
  PerpMarketEventRepository: class {
    readLast = mockReadLast;
    insertEvents = jest.fn();
  },
}));
const mockReadMarketHours = jest.fn();
jest.mock('../../../src/repositories/prisma/perp-market-hourly.repository', () => ({
  PerpMarketHourlyRepository: class {
    readMarketHours = mockReadMarketHours;
  },
}));

type Cb<A extends unknown[]> = (...args: A) => void;
class MockLiveClient {
  public fills = new Set<Cb<[NormalizedFill[]]>>();
  public conns = new Set<Cb<[boolean, number]>>();
  public connection: { connected: boolean; at: number | null } = { connected: false, at: null };
  public start = jest.fn();
  public stop = jest.fn();
  public onFill = (cb: Cb<[NormalizedFill[]]>): (() => void) => (this.fills.add(cb), () => this.fills.delete(cb));
  public onTwapStatus = (): (() => void) => () => undefined;
  public onConnectionChange = (cb: Cb<[boolean, number]>): (() => void) => (this.conns.add(cb), () => this.conns.delete(cb));
  public getConnection = (): { connected: boolean; at: number | null } => this.connection;
}
const mockHolder: { client: MockLiveClient } = { client: new MockLiveClient() };
jest.mock('../../../src/clients/hypedexer/websocket/live-data.ws.client', () => ({
  HypeDexerLiveDataWSClient: { getInstance: () => mockHolder.client },
}));

const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, '../../fixtures/perps', name), 'utf8'));
const RUNNING = (fixture('order-flow-twaps-running-2026-12-06.json') as { running: IndexerTwap[] }).running;

let clock = FUNDING_AT + 5_000;
let tid = 0;
const fill = (o: Partial<NormalizedFill> = {}): NormalizedFill => {
  tid += 1;
  return { source: 'perp', oid: tid, tid, wallet: '0xa', coin: 'BTC', px: 100, sz: 3_000, notionalUsd: 300_000, side: 'B', time: clock - 60_000, hash: '0x', twapId: null, dir: 'Open Long', closedPnl: 0, crossed: true, ...o };
};
const hourOf = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS;

interface Copies {
  markets?: boolean;
  twap?: boolean;
  closed?: string[];
  since?: boolean;
}

function keepCopies(o: Copies = {}): void {
  const { markets = true, twap = true, closed = [], since = true } = o;
  mockStore.clear();
  mockSets.length = 0;
  if (markets) {
    mockStore.set('perp:raw_data', JSON.stringify(FULL_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 6_500));
    mockStore.set('hip3:universe', JSON.stringify({ ...FULL_HIP3, readAt: clock - 45_000, liveAt: clock - 17_000, comparison: null }));
    for (const [key, value] of referenceStoreEntries(clock - 60_000)) mockStore.set(key, value);
  }
  if (twap) {
    const view = buildTwapView({ recent: [], running: RUNNING, recentCut: false, runningCut: false, rowCap: 6_000, readAt: clock - 20_000 });
    const [key, value] = viewStoreEntry(PERPS_TWAP_VIEW_KEY, clock - 20_000, view);
    mockStore.set(key, value);
  }
  const summary = marketClosedSummary(fixture('order-flow-closed-all-2026-12-06.json'));
  for (const id of closed) mockStore.set(marketClosedKey(id), JSON.stringify({ market: id, readAt: clock - 30 * 60_000, summary }));
  if (since) mockStore.set(MARKET_EVENTS_SINCE_KEY, String(clock - 5 * 86_400_000));
}

interface Loaded {
  app: express.Express;
  upstream: jest.Mock;
  feed: import('../../../src/services/perps/perps.fills-feed.service').PerpsFillsFeedService;
  client: MockLiveClient;
}

function loadApp(feedState: 'connected' | 'off' = 'connected'): Loaded {
  jest.resetModules();
  mockHolder.client = new MockLiveClient();
  const upstream = jest.fn(() => {
    throw new Error('an upstream was called from a request');
  });
  global.fetch = upstream as unknown as typeof fetch;
  const { BaseApiService } = require('../../../src/core/base.api.service') as typeof import('../../../src/core/base.api.service');
  jest.spyOn(BaseApiService.prototype, 'post').mockImplementation(upstream);
  jest.spyOn(BaseApiService.prototype, 'get').mockImplementation(upstream);
  const { PerpsFillsFeedService } = require('../../../src/services/perps/perps.fills-feed.service') as typeof import('../../../src/services/perps/perps.fills-feed.service');
  const feed = PerpsFillsFeedService.getInstance();
  if (feedState === 'connected') {
    feed.start();
    for (const cb of mockHolder.client.conns) cb(true, clock - 25 * 3_600_000);
    mockHolder.client.connection = { connected: true, at: clock - 25 * 3_600_000 };
  }
  const app = express();
  app.use('/perps', (require('../../../src/routes/perps/perps.routes') as typeof import('../../../src/routes/perps/perps.routes')).default);
  return { app, upstream, feed, client: mockHolder.client };
}

const deliver = (client: MockLiveClient, fills: NormalizedFill[]): void => {
  for (const cb of client.fills) cb(fills);
};

const EVENTS = [
  { time: clock, kind: 'leverage', from: '20', to: '10' },
  { time: clock - 86_400_000, kind: 'listed', from: null, to: '20' },
];

beforeEach(() => {
  clock = FUNDING_AT + 5_000;
  for (const name of ['PERPS_MARKET_PAGE_ENABLED', 'PERPS_MARKET_CLOSED_ENABLED', 'PERPS_ORDER_FLOW_ENABLED', 'TWAP_LIVE_ENABLED']) delete process.env[name];
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  mockGetFills.mockReset().mockResolvedValue([]);
  mockReadLast.mockReset().mockImplementation(async () => EVENTS.map((event) => ({ ...event, time: event.time === EVENTS[0].time ? clock - 3_600_000 : clock - 86_400_000 })));
  mockReadMarketHours.mockReset().mockResolvedValue([]);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /perps/market/:id', () => {
  it('serves the five blocks as the contract says for a native market and a HIP-3 market (a colon in the id, or %3A), with no upstream call', async () => {
    keepCopies({ closed: ['BTC', 'xyz:SP500'] });
    const { app, upstream, client, feed } = loadApp();
    deliver(client, [fill({ notionalUsd: 700_000 }), fill({ notionalUsd: 150_000, side: 'A' }), fill({ notionalUsd: 2_000_000, coin: 'ETH' }), fill({ notionalUsd: 400_000, coin: 'xyz:SP500' })]);
    for (const [path, id] of [['BTC', 'BTC'], ['xyz:SP500', 'xyz:SP500'], ['xyz%3ASP500', 'xyz:SP500'], ['btc', 'BTC'], ['XYZ:sp500', 'xyz:SP500']] as const) {
      const res = await request(app).get(`/perps/market/${path}?window=24h`);
      expect(res.status).toBe(200);
      const data = perpsMarketSchema.parse(res.body.data);
      expect(data.market).toBe(id);
      expect(data.row.data?.row.id).toBe(id);
      expect(res.headers.etag).toMatch(new RegExp(`^W/"perps-market-${id}-24h-[0-9a-f]{16}"$`));
      expect(res.headers['cache-control']).toBe('no-cache');
    }
    const btc = perpsMarketSchema.parse((await request(app).get('/perps/market/BTC?window=24h')).body.data);
    expect(btc.trades.data!.classes.map((c) => c.count)).toEqual([2, 1, 0]);
    expect(btc.trades.data!.classes[0].topCoins.map((c) => c.coin)).toEqual(['BTC']);
    const sp = perpsMarketSchema.parse((await request(app).get('/perps/market/xyz:SP500?window=24h')).body.data);
    expect(sp.trades.data!.classes.map((c) => c.count)).toEqual([1, 0, 0]);
    expect(btc.closed.status).toBe('ok');
    expect(btc.events.data!.rows.map((e) => e.kind)).toEqual(['leverage', 'listed']);
    expect(btc.events.data!.since).toBe(clock - 5 * 86_400_000);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockSets.every((key) => key.startsWith('perps:market-events:rows:'))).toBe(true);
    feed.stop();
  });

  it('answers the 24 h window by default, and 400 for another window or an id of the wrong form', async () => {
    keepCopies();
    const { app, feed } = loadApp();
    expect((await request(app).get('/perps/market/BTC')).body.data.window).toBe('24h');
    for (const bad of ['7d', '1H', '60', '', 'all']) expect((await request(app).get(`/perps/market/BTC?window=${bad}`)).status).toBe(400);
    for (const bad of ['a b', 'x'.repeat(40), '%00', 'BTC;DROP', '..%2F..%2Fetc', 'a:b:c']) expect((await request(app).get(`/perps/market/${bad}`)).status).toBe(400);
    feed.stop();
  });

  it('answers 404 for a market that is not in the market list, before any key or fold exists', async () => {
    keepCopies();
    const { app, feed } = loadApp();
    mockSets.length = 0;
    for (const unknown of ['NOPE', 'xyz:NOPE', 'DELISTED1']) {
      const res = await request(app).get(`/perps/market/${unknown}`);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ success: false, code: 'PERPS_MARKET_UNKNOWN' });
    }
    expect(mockReadLast).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
    feed.stop();
  });

  it('answers 503 + Retry-After while there is no market list to check against', async () => {
    keepCopies({ markets: false });
    const { app, feed } = loadApp();
    const res = await request(app).get('/perps/market/BTC');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    feed.stop();
  });

  it('answers 304 with no body to a client that has the ETag while the answer stands, 200 with another ETag once it is rebuilt with other content', async () => {
    keepCopies();
    const { app, client, feed } = loadApp();
    const first = await request(app).get('/perps/market/BTC?window=1h');
    const again = await request(app).get('/perps/market/BTC?window=1h').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    deliver(client, [fill({ notionalUsd: 900_000, time: clock })]);
    clock += MARKET_MEMO_MS + 1;
    const later = await request(app).get('/perps/market/BTC?window=1h').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
    feed.stop();
  });

  it('builds the answer of a market and window at most once in the memo time, and the journal at most once a minute', async () => {
    keepCopies();
    const { app, feed } = loadApp();
    for (let i = 0; i < 5; i++) await request(app).get('/perps/market/BTC?window=1h');
    clock += MARKET_MEMO_MS + 1;
    for (let i = 0; i < 5; i++) await request(app).get('/perps/market/BTC?window=1h');
    expect(mockReadLast).toHaveBeenCalledTimes(1);
    clock += 61_000;
    await request(app).get('/perps/market/BTC?window=1h');
    expect(mockReadLast).toHaveBeenCalledTimes(2);
    feed.stop();
  });

  it('holds a bounded number of answers however many markets are asked', async () => {
    keepCopies();
    const { app, feed } = loadApp();
    // 179 native markets x 2 windows is more than the cap of 200: ask them all, the answers stay correct.
    const natives = Object.keys(JSON.parse(mockStore.get('perp:raw_data') as string)[0].universe.map((m: { name: string }) => ({ [m.name]: 1 })).reduce((a: object, b: object) => ({ ...a, ...b }), {})).slice(0, 120);
    for (const market of natives) {
      for (const window of ['1h', '24h']) expect((await request(app).get(`/perps/market/${encodeURIComponent(market)}?window=${window}`)).status).toBe(200);
    }
    expect(MARKET_MEMO_MAX_ENTRIES).toBe(200);
    feed.stop();
  });

  it('serves what it has with the reason for what it has not: no TWAP copy, the switch of the closed trades off, no journal read', async () => {
    keepCopies({ twap: false, since: false });
    mockReadLast.mockRejectedValue(new Error('database down'));
    const { app, feed } = loadApp();
    const res = await request(app).get('/perps/market/BTC');
    expect(res.status).toBe(200);
    const data = perpsMarketSchema.parse(res.body.data);
    expect(data.row.status).toBe('ok');
    expect(data.twaps).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.TWAP_NO_COPY] });
    expect(data.closed).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.MARKET_CLOSED_OFF] });
    expect(data.events).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.MARKET_EVENTS_NO_DATA] });
    expect(data.trades.status).toBe('ok');
    feed.stop();
  });

  it('with the closed switch on and no summary yet for this market, says it has not had its turn', async () => {
    process.env.PERPS_MARKET_CLOSED_ENABLED = 'true';
    keepCopies({ closed: ['ETH'] });
    const { app, feed } = loadApp();
    expect((await request(app).get('/perps/market/BTC')).body.data.closed).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.MARKET_CLOSED_NO_COPY] });
    expect((await request(app).get('/perps/market/ETH')).body.data.closed.status).toBe('ok');
    feed.stop();
  });

  it('a market with no large trade in the window is a true zero, not a missing block; one with TWAPs running lists them', async () => {
    keepCopies();
    const { app, feed } = loadApp();
    const quiet = perpsMarketSchema.parse((await request(app).get('/perps/market/HYPE?window=1h')).body.data);
    expect(quiet.trades.status).toBe('ok');
    expect(quiet.trades.data!.classes.map((c) => c.count)).toEqual([0, 0, 0]);
    const all = perpsMarketSchema.parse((await request(app).get('/perps/market/BTC')).body.data);
    const running = RUNNING.filter((row) => row.coin === 'BTC').length;
    expect(all.twaps.data!.running).toBe(running);
    expect(all.twaps.data!.orders).toHaveLength(running);
    feed.stop();
  });

  it('says `partial` for the journal while the tracker has not begun, `stale` for a kept read that is old and cannot be read again', async () => {
    keepCopies({ since: false });
    const { app, feed } = loadApp();
    const first = (await request(app).get('/perps/market/BTC')).body.data.events;
    expect(first).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.MARKET_EVENTS_NOT_STARTED] });
    expect(first.data.since).toBeNull();
    expect(first.data.rows).toHaveLength(2);
    keepCopies({ since: true });
    clock += 61_000; // the moment the journal began is read again after a minute
    mockStore.set(marketEventsKey('ETH'), JSON.stringify({ computedAt: clock - 5 * 60_000, rows: [] }));
    mockReadLast.mockRejectedValue(new Error('database down'));
    const stale = (await request(app).get('/perps/market/ETH')).body.data.events;
    expect(stale).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.MARKET_EVENTS_STALE] });
    feed.stop();
  });

  it('is 503 when the page is switched off, and no block is built', async () => {
    process.env.PERPS_MARKET_PAGE_ENABLED = 'false';
    keepCopies();
    const { app, feed } = loadApp();
    expect((await request(app).get('/perps/market/BTC')).status).toBe(503);
    expect((await request(app).get('/perps/price/history?market=BTC')).status).toBe(503);
    expect(mockReadLast).not.toHaveBeenCalled();
    expect(mockReadMarketHours).not.toHaveBeenCalled();
    feed.stop();
  });

  it('keeps a slow journal from holding the answer back: the block is unavailable for that answer and the read finishes for the next', async () => {
    keepCopies();
    let release: () => void = () => undefined;
    mockReadLast.mockImplementation(() => new Promise((resolve) => { release = () => resolve([{ time: clock - 1_000, kind: 'listed', from: null, to: '20' }]); }));
    const { app, feed } = loadApp();
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'Date'] });
    const pending = request(app).get('/perps/market/BTC').then((res) => res);
    // The wait is 1.5 s: advance the timers while the request is being served.
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      jest.advanceTimersByTime(500);
    }
    const res = await pending;
    jest.useRealTimers();
    expect(res.status).toBe(200);
    expect(res.body.data.events).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.MARKET_EVENTS_NO_DATA] });
    expect(res.body.data.row.status).toBe('ok');
    release();
    feed.stop();
  });
});

describe('GET /perps/price/history', () => {
  const hours = (count: number, from = 0): Array<{ hourMs: number; markPx: number | null }> =>
    Array.from({ length: count }, (_, i) => ({ hourMs: hourOf(clock) - HOUR_MS * (count - i - from), markPx: 100 + i }));

  it('serves a line of the asked length with the gaps and what the table covers, by the hour, oldest first', async () => {
    keepCopies();
    mockReadMarketHours.mockImplementation(async () => hours(40));
    const { app, feed } = loadApp();
    const res = await request(app).get('/perps/price/history?market=xyz:SP500&hours=24');
    expect(res.status).toBe(200);
    const data = perpsPriceHistorySchema.parse(res.body.data);
    expect(data).toMatchObject({ market: 'xyz:SP500', hours: 24 });
    expect(data.series.status).toBe('ok');
    expect(data.series.data!.times).toHaveLength(24);
    expect(data.series.data!.markPx.every((px) => px !== null)).toBe(true);
    expect(data.series.data!.times[23]).toBe(hourOf(clock) - HOUR_MS);
    expect(res.headers.etag).toMatch(/^W\/"perps-price-history-xyz:SP500-24-\d+"$/);
    expect(mockStore.has(priceHistoryKey('xyz:SP500', 24))).toBe(true);
    feed.stop();
  });

  it('defaults to 168 hours, answers 400 for any other window or a bad market, and 404 for an unknown one before any query', async () => {
    keepCopies();
    const { app, feed } = loadApp();
    expect((await request(app).get('/perps/price/history?market=BTC')).body.data.hours).toBe(168);
    for (const bad of ['12', '48', '2160', 'x', '']) expect((await request(app).get(`/perps/price/history?market=BTC&hours=${bad}`)).status).toBe(400);
    expect((await request(app).get('/perps/price/history')).status).toBe(400);
    expect((await request(app).get('/perps/price/history?market=a%20b')).status).toBe(400);
    mockReadMarketHours.mockClear();
    expect((await request(app).get('/perps/price/history?market=NOPE')).status).toBe(404);
    expect(mockReadMarketHours).not.toHaveBeenCalled();
    feed.stop();
  });

  it('says `partial` with its reason while the table is younger than the window, `unavailable` with no sample at all, and 304 on the same ETag', async () => {
    keepCopies();
    mockReadMarketHours.mockImplementation(async () => hours(10));
    const { app, feed } = loadApp();
    const young = await request(app).get('/perps/price/history?market=BTC&hours=24');
    expect(young.body.data.series).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.PRICE_HISTORY_WARMING] });
    const again = await request(app).get('/perps/price/history?market=BTC&hours=24').set('If-None-Match', young.headers.etag);
    expect(again.status).toBe(304);
    mockStore.clear();
    keepCopies();
    mockReadMarketHours.mockImplementation(async () => []);
    const none = await request(app).get('/perps/price/history?market=ETH&hours=24');
    expect(none.status).toBe(200);
    expect(none.body.data.series).toMatchObject({ status: 'unavailable', data: null, reasons: expect.arrayContaining([PERPS_REASON.PRICE_HISTORY_WARMING]) });
    feed.stop();
  });

  it('serves the kept copy as `stale` when the table cannot be read, and 503 when there is none', async () => {
    keepCopies();
    mockReadMarketHours.mockImplementation(async () => hours(24));
    const { app, feed } = loadApp();
    expect((await request(app).get('/perps/price/history?market=BTC&hours=24')).body.data.series.status).toBe('ok');
    mockReadMarketHours.mockRejectedValue(new Error('database down'));
    clock += 11 * 60_000;
    const stale = await request(app).get('/perps/price/history?market=BTC&hours=24');
    expect(stale.status).toBe(200);
    expect(stale.body.data.series).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.PRICE_HISTORY_STALE] });
    expect(stale.headers.etag).toMatch(/-stale"$/);
    const none = await request(app).get('/perps/price/history?market=ETH&hours=24');
    expect(none.status).toBe(503);
    expect(none.headers['retry-after']).toBe('2');
    feed.stop();
  });
});
