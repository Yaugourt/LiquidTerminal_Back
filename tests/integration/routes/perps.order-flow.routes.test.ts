/**
 * GET /perps/order-flow through the real route and services. The only fakes: Redis (the copies), the shared HypeDexer
 * live-data client (no socket is opened) and the paths that would call a provider, which must stay unused: a request
 * reads this process and Redis, never an upstream and never a database.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ORDER_FLOW_CLOSED_KEY, ORDER_FLOW_MEMO_MS, ORDER_FLOW_PNL_KEY } from '../../../src/constants/perps.order-flow';
import { PERPS_TWAP_VIEW_KEY } from '../../../src/constants/perps.cache';
import { perpsOrderFlowSchema } from '../../../src/contracts/perps/order-flow';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildTwapView } from '../../../src/services/perps/perps.twap';
import { parseClosedSummary, parsePnl } from '../../../src/services/perps/perps.order-flow-loops.service';
import type { IndexerTwap } from '../../../src/services/indexer/indexer-twaps.service';
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { FUNDING_AT } from '../../fixtures/perps/funding-inputs';
import { viewStoreEntry } from '../../fixtures/perps/order-cost-inputs';
import { referenceStoreEntries } from '../../fixtures/perps/reference-inputs';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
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

interface Copies {
  markets?: boolean;
  twap?: boolean;
  closed?: boolean;
  pnl?: boolean;
}

function keepCopies(o: Copies = {}): void {
  const { markets = true, twap = true, closed = true, pnl = true } = o;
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
  if (closed) {
    mockStore.set(ORDER_FLOW_CLOSED_KEY, JSON.stringify({ readAt: clock - 60_000, windows: { '24h': { readAt: clock - 60_000, summary: parseClosedSummary(fixture('order-flow-closed-24h-2026-12-06.json')) }, all: { readAt: clock - 60_000, summary: parseClosedSummary(fixture('order-flow-closed-all-2026-12-06.json')) } } }));
  }
  if (pnl) mockStore.set(ORDER_FLOW_PNL_KEY, JSON.stringify(parsePnl(fixture('order-flow-daily-pnl-2026-12-06.json'), clock - 3_600_000)));
}

interface Loaded {
  app: express.Express;
  upstream: jest.Mock;
  feed: import('../../../src/services/perps/perps.fills-feed.service').PerpsFillsFeedService;
  client: MockLiveClient;
}

/** A fresh app and fresh singletons; `feed: 'connected'` starts the ring on the fake socket, 'off' leaves it unstarted. */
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
    // The ring is fed by the fake socket exactly as the real client feeds it; the gap-fill is the stubbed provider call.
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

beforeEach(() => {
  clock = FUNDING_AT + 5_000;
  for (const name of ['PERPS_ORDER_FLOW_ENABLED', 'PERPS_ORDER_FLOW_DAILY_PNL_ENABLED', 'TWAP_LIVE_ENABLED']) delete process.env[name];
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  // The gap-fill's provider call: no large trade in the last day, unless a test says the provider is down.
  mockGetFills.mockReset().mockResolvedValue([]);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /perps/order-flow', () => {
  it('serves the five blocks as the contract says, for both windows, with no upstream call and no write', async () => {
    keepCopies();
    const { app, upstream, client, feed } = loadApp();
    deliver(client, [fill({ notionalUsd: 700_000 }), fill({ notionalUsd: 150_000, side: 'A' }), fill({ notionalUsd: 2_000_000, coin: 'ETH' })]);
    for (const window of ['1h', '24h'] as const) {
      const res = await request(app).get(`/perps/order-flow?window=${window}`);
      expect(res.status).toBe(200);
      const data = perpsOrderFlowSchema.parse(res.body.data);
      expect(data.window).toBe(window);
      expect(data.fills.data!.classes.map((c) => c.count)).toEqual([3, 2, 1]);
      expect(data.running.data!.perp.orders).toBe(8);
      expect(data.running.data!.spot.orders).toBe(4);
      expect(data.closed.status).toBe('ok');
      expect(data.twap.status).toBe('ok');
      expect(res.headers['cache-control']).toBe('no-cache');
      expect(res.headers.etag).toMatch(new RegExp(`^W/"perps-order-flow-${window}-[0-9a-f]{16}"$`));
    }
    expect(upstream).not.toHaveBeenCalled();
    expect(mockSets).toEqual([]);
    feed.stop();
  });

  it('answers the 24 h window by default and 400 for any other', async () => {
    keepCopies();
    const { app, feed } = loadApp();
    expect((await request(app).get('/perps/order-flow')).body.data.window).toBe('24h');
    for (const bad of ['7d', '1H', '60', '', 'all']) {
      const res = await request(app).get(`/perps/order-flow?window=${bad}`);
      expect(res.status).toBe(400);
    }
    feed.stop();
  });

  it('answers 304 with no body to a client that has the ETag while the answer stands, and 200 with a new ETag once it is rebuilt with other content', async () => {
    keepCopies();
    const { app, client, feed } = loadApp();
    const first = await request(app).get('/perps/order-flow?window=1h');
    const again = await request(app).get('/perps/order-flow?window=1h').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    deliver(client, [fill({ notionalUsd: 900_000, time: clock })]);
    clock += ORDER_FLOW_MEMO_MS + 1;
    const later = await request(app).get('/perps/order-flow?window=1h').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
    feed.stop();
  });

  it('builds the answer at most once in the memo time, however many requests come in', async () => {
    keepCopies();
    const { app, client, feed } = loadApp();
    const first = await request(app).get('/perps/order-flow?window=1h');
    deliver(client, [fill({ notionalUsd: 900_000 })]);
    const second = await request(app).get('/perps/order-flow?window=1h');
    expect(second.body.data.updatedAt).toBe(first.body.data.updatedAt);
    expect(second.body.data.fills.data.classes[0].count).toBe(first.body.data.fills.data.classes[0].count);
    feed.stop();
  });

  it('says 503 with Retry-After before any block has anything: no feed, no copy', async () => {
    keepCopies({ markets: false, twap: false, closed: false, pnl: false });
    const { app } = loadApp('off');
    const res = await request(app).get('/perps/order-flow');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({ success: false, code: 'PERPS_ORDER_FLOW_UNAVAILABLE' });
  });

  it('says 503 when the tab is switched off, and the feed makes no call', async () => {
    process.env.PERPS_ORDER_FLOW_ENABLED = 'false';
    keepCopies();
    const { app, feed, client } = loadApp();
    expect((await request(app).get('/perps/order-flow')).status).toBe(503);
    expect(feed.isStarted()).toBe(false);
    expect(client.start).not.toHaveBeenCalled();
  });

  it('serves what it has with the reason for what it has not: no daily result (off), no TWAP copy, a ring that does not hold the day', async () => {
    keepCopies({ pnl: false, twap: false });
    const { app, feed } = loadApp();
    const res = await request(app).get('/perps/order-flow');
    expect(res.status).toBe(200);
    const data = perpsOrderFlowSchema.parse(res.body.data);
    expect(data.pnl).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.ORDER_FLOW_PNL_OFF] });
    expect(data.twap).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.TWAP_NO_COPY] });
    expect(data.running).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.TWAP_NO_COPY] });
    expect(data.fills.status).toBe('ok');
    feed.stop();
  });

  it('shows the daily result when its switch is on and a copy exists, `stale` once the copy is old', async () => {
    process.env.PERPS_ORDER_FLOW_DAILY_PNL_ENABLED = 'true';
    keepCopies();
    const { app, feed } = loadApp();
    expect((await request(app).get('/perps/order-flow')).body.data.pnl.status).toBe('ok');
    clock += 19 * 3_600_000;
    keepCopies();
    mockStore.set(ORDER_FLOW_PNL_KEY, JSON.stringify(parsePnl(fixture('order-flow-daily-pnl-2026-12-06.json'), FUNDING_AT - 3_600_000)));
    expect((await request(app).get('/perps/order-flow')).body.data.pnl).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.ORDER_FLOW_PNL_STALE] });
    feed.stop();
  });

  it('tells the fills are partial while the ring has run for minutes only, and from when', async () => {
    keepCopies();
    mockGetFills.mockRejectedValue(new Error('provider down')); // the gap-fill cannot reach back
    const { app, feed, client } = loadApp();
    // The ring started 20 minutes ago.
    feed.ring.markDisconnected(clock - 24 * 3_600_000);
    for (const cb of client.conns) cb(true, clock - 20 * 60_000);
    deliver(client, [fill({ notionalUsd: 300_000 })]);
    const res = await request(app).get('/perps/order-flow?window=24h');
    const data = perpsOrderFlowSchema.parse(res.body.data);
    expect(data.fills.status).toBe('partial');
    expect(data.fills.reasons).toContain(PERPS_REASON.ORDER_FLOW_FILLS_COVERAGE_PARTIAL);
    expect(data.fills.data!.coverage.fromMs).toBe(clock - 20 * 60_000);
    feed.stop();
  });

  it('reads `stale` fills when the feed has been down for over five minutes', async () => {
    keepCopies();
    const { app, feed, client } = loadApp();
    for (const cb of client.conns) cb(false, clock - 6 * 60_000);
    client.connection = { connected: false, at: null };
    const res = await request(app).get('/perps/order-flow?window=1h');
    expect(res.body.data.fills).toMatchObject({ status: 'stale', readAt: clock - 6 * 60_000, reasons: expect.arrayContaining([PERPS_REASON.ORDER_FLOW_FILLS_FEED_DOWN]) });
    feed.stop();
  });
});
