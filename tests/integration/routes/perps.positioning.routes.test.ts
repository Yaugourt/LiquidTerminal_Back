/**
 * The Positioning routes through the real router and services. The only fakes: Redis (the copies the loop and
 * the scheduler keep), the repository (our tables) and the two provider services the rankings are computed from.
 * No request may start an upstream call, build a snapshot from the positions, or compute a ranking.
 */
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import request from 'supertest';
import {
  POSITIONING_HIP3_VIEW_KEY,
  POSITIONING_LAST_KEY,
  POSITIONING_MEMBERS_KEY,
  positioningCoinKey,
  positioningHistoryKey,
  positioningLeaderboardViewKey,
} from '../../../src/constants/perps.positioning';
import { perpsPositioningCoinSchema, perpsPositioningHip3LeaderboardSchema, perpsPositioningMarketSchema, perpsPositioningLeaderboardSchema, perpsPositioningSchema } from '../../../src/contracts/perps/positioning';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { OI_AT, fullSnapshot } from '../../fixtures/perps/oi-inputs';
import { viewStoreEntry } from '../../fixtures/perps/order-cost-inputs';
import { referenceStoreEntries } from '../../fixtures/perps/reference-inputs';
import { AGGREGATE, AGGREGATE_AT, HIP3_RANKING_ROWS, HOUR_MS, MEMBERS, READ_HOUR, RANKING_30D_PNL, RANKING_7D_VOLUME, RECORDED_HOURS, address, hourWithCohort } from '../../fixtures/perps/positioning-inputs';

jest.mock('../../../src/middleware/apiRateLimiter', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction): void => next();
  return { marketRateLimiter: pass, passthroughRateLimiter: pass, indexerAddressQueryRateLimiter: pass };
});
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {}, prismaHistorical: {} }));

const mockStore = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string) => void mockStore.set(key, value),
    mget: async (keys: string[]) => keys.map((key) => mockStore.get(key) ?? null),
    isHealthy: () => true,
    getClient: () => ({ get: async (key: string) => mockStore.get(key) ?? null }),
  },
}));

const mockReadHistory = jest.fn();
const mockReadCoin = jest.fn();
jest.mock('../../../src/repositories/prisma/positioning.repository', () => ({
  PositioningRepository: class {
    readHistory = mockReadHistory;
    readCoinHours = mockReadCoin;
    setCohort = jest.fn();
    replaceCoinHour = jest.fn();
  },
}));
const mockLeaderboardWindow = jest.fn();
const mockHip3Leaderboard = jest.fn();
jest.mock('../../../src/services/indexer/indexer-users.service', () => ({ IndexerUsersService: { getInstance: () => ({ getLeaderboardWindow: mockLeaderboardWindow }) } }));
jest.mock('../../../src/services/indexer/indexer-hip3.service', () => ({ IndexerHip3Service: { getInstance: () => ({ getLeaderboard: mockHip3Leaderboard }) } }));
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({ HistoricalStatsService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({ HistoricalChartService: { getInstance: () => ({}) } }));

let clock = AGGREGATE_AT + 20_000;

function keepCopies(o: { aggregate?: boolean; members?: boolean; markets?: boolean; aggregateAgeMs?: number } = {}): void {
  const { aggregate = true, members = true, markets = true, aggregateAgeMs = 0 } = o;
  mockStore.clear();
  if (aggregate) mockStore.set(POSITIONING_LAST_KEY, JSON.stringify({ ...AGGREGATE, updatedAt: new Date(AGGREGATE_AT - aggregateAgeMs).toISOString() }));
  if (members) mockStore.set(POSITIONING_MEMBERS_KEY, JSON.stringify({ ...MEMBERS, readAt: AGGREGATE_AT - aggregateAgeMs }));
  if (markets) {
    mockStore.set('perp:raw_data', JSON.stringify(FULL_NATIVE));
    mockStore.set('perp:raw_data:updated_at', String(clock - 6_500));
    mockStore.set('hip3:universe', JSON.stringify({ ...FULL_HIP3, readAt: clock - 45_000, liveAt: clock - 17_000, comparison: null }));
    for (const [key, value] of referenceStoreEntries(clock - 60_000)) mockStore.set(key, value);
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
  return { app, upstream };
}

beforeEach(() => {
  clock = AGGREGATE_AT + 20_000;
  for (const name of ['PERPS_POSITIONING_ENABLED', 'PERPS_POSITIONING_LEADERBOARD_ENABLED', 'PERPS_POSITIONING_HIP3_LEADERBOARD_ENABLED']) delete process.env[name];
  mockReadHistory.mockReset().mockImplementation(async (from: number, to: number) => RECORDED_HOURS.filter((row) => row.hourMs >= from && row.hourMs <= to));
  mockReadCoin.mockReset().mockImplementation(async (_coin: string, from: number, to: number) =>
    Array.from({ length: 30 }, (_, i) => ({ hourMs: READ_HOUR - (29 - i) * HOUR_MS, longNotional: 1_000 + i, shortNotional: 500, longCount: 5, shortCount: 3, traderCount: 8 })).filter((row) => row.hourMs >= from && row.hourMs <= to)
  );
  mockLeaderboardWindow.mockReset();
  mockHip3Leaderboard.mockReset();
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /perps/positioning', () => {
  it('serves the five blocks as the contract says, from the copies, with no upstream and one read of the table', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/positioning?hours=24');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = perpsPositioningSchema.parse(res.body.data);
    expect(data.hours).toBe(24);
    expect(data.updatedAt).toBe(AGGREGATE_AT);
    for (const key of ['totals', 'coins', 'members', 'history'] as const) expect([key, data[key].status]).toEqual([key, 'ok']);
    expect(data.cohort.status).toBe('partial');
    expect(data.totals.data?.tradersScanned).toBe(80);
    expect(data.coins.data?.rows.find((row) => row.coin === 'BTC')?.longShareOfOi).not.toBeNull();
    expect(data.history.data?.times).toHaveLength(24);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"perps-positioning-24-/);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockReadHistory).toHaveBeenCalledTimes(1);
    expect(mockReadHistory.mock.calls[0][0]).toBe(READ_HOUR - 23 * HOUR_MS);
    expect(mockReadHistory.mock.calls[0][1]).toBe(READ_HOUR);
  });

  it('defaults to 168 hours and refuses a window that is not one of the three', async () => {
    keepCopies();
    const { app } = loadApp();
    expect((await request(app).get('/perps/positioning')).body.data.hours).toBe(168);
    for (const bad of ['5', '0', '24.5', '-1', 'abc', '1e3', '720 ']) expect((await request(app).get(`/perps/positioning?hours=${encodeURIComponent(bad)}`)).status).toBe(400);
    expect((await request(app).get('/perps/positioning?hours=720')).status).toBe(200);
  });

  it('answers 304 to a client that has the ETag, and 200 once the loop has written a new reading', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/positioning?hours=24');
    clock += 100;
    const again = await request(app).get('/perps/positioning?hours=24').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text).toBe('');
    mockStore.set(POSITIONING_LAST_KEY, JSON.stringify({ ...AGGREGATE, updatedAt: new Date(AGGREGATE_AT + 60_000).toISOString() }));
    clock += 3_000;
    const later = await request(app).get('/perps/positioning?hours=24').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
  });

  it('reads the table once a minute per window, not once a request', async () => {
    keepCopies();
    const { app } = loadApp();
    await request(app).get('/perps/positioning?hours=168');
    await request(app).get('/perps/positioning?hours=168');
    clock += 30_000;
    await request(app).get('/perps/positioning?hours=168');
    expect(mockReadHistory).toHaveBeenCalledTimes(1);
    clock += 40_000;
    await request(app).get('/perps/positioning?hours=168');
    expect(mockReadHistory).toHaveBeenCalledTimes(2);
  });

  it('serves the last book as stale, never an error, when the loop has stopped (the source is down)', async () => {
    keepCopies({ aggregateAgeMs: 3 * 3_600_000 });
    clock = AGGREGATE_AT + 3 * 3_600_000 + 5_000;
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/positioning?hours=24');
    expect(res.status).toBe(200);
    const data = perpsPositioningSchema.parse(res.body.data);
    expect(data.totals).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.POSITIONING_STALE] });
    expect(data.totals.data).not.toBeNull();
    expect(data.updatedAt).toBe(AGGREGATE_AT - 3 * 3_600_000);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers the history alone when the book is missing, and the book alone when the table cannot be read', async () => {
    keepCopies({ aggregate: false, members: false });
    const first = loadApp();
    const noBook = perpsPositioningSchema.parse((await request(first.app).get('/perps/positioning?hours=24')).body.data);
    expect(noBook.totals.status).toBe('unavailable');
    expect(noBook.history.status).toBe('ok');

    keepCopies();
    mockReadHistory.mockRejectedValue(new Error('the pool is full'));
    const second = loadApp();
    const res = await request(second.app).get('/perps/positioning?hours=24');
    expect(res.status).toBe(200);
    const data = perpsPositioningSchema.parse(res.body.data);
    expect(data.totals.status).toBe('ok');
    expect(data.history).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.POSITIONING_HISTORY_NO_COPY] });
  });

  it('is a 503 with Retry-After before the first copy and with an empty table, then 200 as soon as the loop has written', async () => {
    keepCopies({ aggregate: false, members: false, markets: false });
    mockReadHistory.mockResolvedValue([]);
    const { app } = loadApp();
    const cold = await request(app).get('/perps/positioning?hours=24');
    expect(cold.status).toBe(503);
    expect(cold.headers['retry-after']).toBe('5');
    expect(cold.body).toEqual({ success: false, error: 'Perps positioning not available yet', code: 'PERPS_POSITIONING_UNAVAILABLE' });
    mockStore.set(POSITIONING_LAST_KEY, JSON.stringify(AGGREGATE));
    clock += 3_000;
    const warm = await request(app).get('/perps/positioning?hours=24');
    expect(warm.status).toBe(200);
    expect(perpsPositioningSchema.parse(warm.body.data).history.status).toBe('unavailable');
  });

  it('is a 503 when PERPS_POSITIONING_ENABLED=false, and reads nothing', async () => {
    keepCopies();
    process.env.PERPS_POSITIONING_ENABLED = 'false';
    const { app } = loadApp();
    expect((await request(app).get('/perps/positioning')).status).toBe(503);
    expect(mockReadHistory).not.toHaveBeenCalled();
  });

  it('ignores a copy that is not what the loop writes', async () => {
    keepCopies();
    mockStore.set(POSITIONING_LAST_KEY, '{"coins":"nope"}');
    mockStore.set(POSITIONING_MEMBERS_KEY, 'not json');
    const { app } = loadApp();
    const res = await request(app).get('/perps/positioning?hours=24');
    expect(res.status).toBe(200);
    const data = perpsPositioningSchema.parse(res.body.data);
    expect(data.totals.status).toBe('unavailable');
    expect(data.members.status).toBe('unavailable');
  });
});

describe('GET /perps/positioning/coin', () => {
  it('serves one coin by the hour, from one read of the table', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/positioning/coin?market=BTC&hours=24');
    expect(res.status).toBe(200);
    const data = perpsPositioningCoinSchema.parse(res.body.data);
    expect(data).toMatchObject({ market: 'BTC', hours: 24 });
    expect(data.series.data?.times).toHaveLength(24);
    expect(res.headers.etag).toMatch(/^W\/"perps-positioning-coin-BTC-24-/);
    expect(mockReadCoin).toHaveBeenCalledTimes(1);
    expect(mockReadCoin.mock.calls[0][0]).toBe('BTC');
    await request(app).get('/perps/positioning/coin?market=BTC&hours=24');
    expect(mockReadCoin).toHaveBeenCalledTimes(1);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers 304 to the ETag it gave', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/positioning/coin?market=ETH');
    const again = await request(app).get('/perps/positioning/coin?market=ETH').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
  });

  it('is a 404 for a market that is not in the list, before any key or read exists', async () => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/perps/positioning/coin?market=NOTACOIN&hours=24');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: 'Unknown market', code: 'PERPS_MARKET_UNKNOWN' });
    expect(mockReadCoin).not.toHaveBeenCalled();
    expect([...mockStore.keys()].some((key) => key.startsWith('perps:positioning:coin'))).toBe(false);
  });

  it('is a 400 for a market that is not a market name, a missing market and a window outside the three', async () => {
    keepCopies();
    const { app } = loadApp();
    for (const query of ['', 'market=', 'market=BT%20C', 'market=BTC;DROP', 'market=BTC&hours=12', `market=${'A'.repeat(80)}`]) expect([query, (await request(app).get(`/perps/positioning/coin?${query}`)).status]).toEqual([query, 400]);
    expect(mockReadCoin).not.toHaveBeenCalled();
  });

  it('answers a HIP-3 market with an unavailable series that says it is not covered, with no read', async () => {
    keepCopies();
    const hip3 = (await fullSnapshot()).perps.rows.find((row) => row.dex !== null)?.id as string;
    const { app } = loadApp();
    const res = await request(app).get(`/perps/positioning/coin?market=${encodeURIComponent(hip3)}&hours=168`);
    expect(res.status).toBe(200);
    const data = perpsPositioningCoinSchema.parse(res.body.data);
    expect(data.series).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.POSITIONING_COIN_NOT_COVERED] });
    expect(mockReadCoin).not.toHaveBeenCalled();
  });

  it('is a 503 with Retry-After 5 while there is no market list to check the name against', async () => {
    keepCopies({ markets: false });
    const { app } = loadApp();
    const res = await request(app).get('/perps/positioning/coin?market=BTC');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
  });

  it('serves the last copy as stale when the table cannot be read, and is a 503 when there is none', async () => {
    keepCopies();
    mockStore.set(positioningCoinKey('BTC', 168), JSON.stringify({ computedAt: clock - 20 * 60_000, toHourMs: READ_HOUR, rows: [hourWithCohort(READ_HOUR)].map((row) => ({ hourMs: row.hourMs, longNotional: 10, shortNotional: 5, longCount: 3, shortCount: 3, traderCount: 6 })) }));
    mockReadCoin.mockRejectedValue(new Error('timeout'));
    const { app } = loadApp();
    const kept = await request(app).get('/perps/positioning/coin?market=BTC&hours=168');
    expect(kept.status).toBe(200);
    expect(perpsPositioningCoinSchema.parse(kept.body.data).series.reasons).toContain(PERPS_REASON.POSITIONING_HISTORY_STALE);
    const none = await request(app).get('/perps/positioning/coin?market=ETH&hours=168');
    expect(none.status).toBe(503);
    expect(none.body.code).toBe('PERPS_POSITIONING_COIN_UNAVAILABLE');
  });
});

describe('GET /perps/positioning/market', () => {
  it('serves the coin\'s own row of the page, with its rank, from the loop\'s copy: no read of the table, no upstream', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const page = perpsPositioningSchema.parse((await request(app).get('/perps/positioning?hours=24')).body.data);
    mockReadHistory.mockClear();
    const res = await request(app).get('/perps/positioning/market?market=BTC');
    expect(res.status).toBe(200);
    const data = perpsPositioningMarketSchema.parse(res.body.data);
    const listed = page.coins.data!.rows;
    expect(data).toMatchObject({ market: 'BTC', updatedAt: AGGREGATE_AT });
    expect(data.now.data?.row).toEqual(listed.find((row) => row.coin === 'BTC'));
    expect(data.now.data?.rank).toBe(listed.findIndex((row) => row.coin === 'BTC') + 1);
    expect(data.now.data).toMatchObject({ coins: listed.length, cohortSize: 80, tradersScanned: 80 });
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.etag).toMatch(/^W\/"perps-positioning-market-BTC-/);
    expect(res.text.length).toBeLessThan(2_000);
    expect(upstream).not.toHaveBeenCalled();
    expect(mockReadHistory).not.toHaveBeenCalled();
    expect(mockReadCoin).not.toHaveBeenCalled();
  });

  it('answers 304 to the ETag it gave, and 200 once the loop has written a new reading', async () => {
    keepCopies();
    const { app } = loadApp();
    const first = await request(app).get('/perps/positioning/market?market=ETH');
    clock += 100;
    expect((await request(app).get('/perps/positioning/market?market=ETH').set('If-None-Match', first.headers.etag)).status).toBe(304);
    mockStore.set(POSITIONING_LAST_KEY, JSON.stringify({ ...AGGREGATE, updatedAt: new Date(AGGREGATE_AT + 60_000).toISOString() }));
    clock += 30_000;
    const later = await request(app).get('/perps/positioning/market?market=ETH').set('If-None-Match', first.headers.etag);
    expect(later.status).toBe(200);
    expect(later.headers.etag).not.toBe(first.headers.etag);
  });

  it('takes the market in any case, names it as the list does, and says a native coin nobody holds has no row', async () => {
    keepCopies();
    const { app } = loadApp();
    expect((await request(app).get('/perps/positioning/market?market=btc')).body.data.market).toBe('BTC');
    const held = new Set(AGGREGATE.coins.map((coin) => coin.coin));
    const unheld = (await fullSnapshot()).perps.rows.find((row) => row.dex === null && !held.has(row.id))?.id;
    if (unheld) expect((await request(app).get(`/perps/positioning/market?market=${unheld}`)).body.data.now.data).toMatchObject({ row: null, rank: null });
  });

  it('is a 404 for a market that is not in the list, and a 400 for a bad form or a missing market', async () => {
    keepCopies();
    const { app } = loadApp();
    const res = await request(app).get('/perps/positioning/market?market=NOTACOIN');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: 'Unknown market', code: 'PERPS_MARKET_UNKNOWN' });
    for (const query of ['', 'market=', 'market=BT%20C', 'market=BTC;DROP']) expect([query, (await request(app).get(`/perps/positioning/market?${query}`)).status]).toEqual([query, 400]);
  });

  it('answers a HIP-3 market with an unavailable block that says it is not covered (an id with a colon, escaped or not)', async () => {
    keepCopies();
    const hip3 = (await fullSnapshot()).perps.rows.find((row) => row.dex !== null)?.id as string;
    const { app } = loadApp();
    for (const spelled of [hip3, encodeURIComponent(hip3)]) {
      const res = await request(app).get(`/perps/positioning/market?market=${spelled}`);
      expect(res.status).toBe(200);
      expect(perpsPositioningMarketSchema.parse(res.body.data).now).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.POSITIONING_COIN_NOT_COVERED] });
    }
  });

  it('serves the last book as stale when the loop has stopped, and an unavailable block when there is none', async () => {
    keepCopies({ aggregateAgeMs: 20 * 60_000 });
    const { app } = loadApp();
    expect(perpsPositioningMarketSchema.parse((await request(app).get('/perps/positioning/market?market=BTC')).body.data).now).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.POSITIONING_STALE] });
    keepCopies({ aggregate: false });
    const none = loadApp();
    expect(perpsPositioningMarketSchema.parse((await request(none.app).get('/perps/positioning/market?market=BTC')).body.data).now).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.POSITIONING_NO_COPY] });
  });

  it('is a 503 with Retry-After 5 while there is no market list, and a 503 when the page is switched off', async () => {
    keepCopies({ markets: false });
    const { app } = loadApp();
    const res = await request(app).get('/perps/positioning/market?market=BTC');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('PERPS_POSITIONING_MARKET_UNAVAILABLE');
    keepCopies();
    process.env.PERPS_POSITIONING_ENABLED = 'false';
    const off = loadApp();
    expect((await request(off.app).get('/perps/positioning/market?market=BTC')).status).toBe(503);
  });
});

describe('the two leaderboards', () => {
  const leaderboardView = async (window: '7d' | '30d' | 'all', by: 'pnl' | 'volume', page: { rows: unknown[]; total: number }, at = clock - 60_000): Promise<[string, string]> => {
    const { leaderboardViewOf } = await import('../../../src/services/perps/perps.positioning');
    return viewStoreEntry(positioningLeaderboardViewKey(window, by), at, leaderboardViewOf(page));
  };

  it('is a 503 with Retry-After until the scheduler has computed the ranking, and the request computes nothing', async () => {
    keepCopies();
    const { app, upstream } = loadApp();
    const res = await request(app).get('/perps/positioning/leaderboard?window=7d&by=volume');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('PERPS_POSITIONING_LEADERBOARD_UNAVAILABLE');
    expect(mockLeaderboardWindow).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('serves the computed ranking with whether each address is in the cohort, with an ETag and a 304', async () => {
    keepCopies();
    const rows = RANKING_7D_VOLUME.rows.map((row, i) => (i === 0 ? { ...(row as object), user: MEMBERS.rows[0].address.toUpperCase().replace('0X', '0x') } : row));
    const [key, value] = await leaderboardView('7d', 'volume', { rows, total: RANKING_7D_VOLUME.total });
    mockStore.set(key, value);
    const { app } = loadApp();
    const res = await request(app).get('/perps/positioning/leaderboard?window=7d&by=volume');
    expect(res.status).toBe(200);
    const data = perpsPositioningLeaderboardSchema.parse(res.body.data);
    expect(data).toMatchObject({ window: '7d', by: 'volume' });
    expect(data.ranking.status).toBe('ok');
    expect(data.ranking.data?.total).toBe(226_641);
    expect(data.ranking.data?.rows).toHaveLength(12);
    expect(data.ranking.data?.rows[0]).toMatchObject({ rank: 1, address: MEMBERS.rows[0].address, inCohort: true });
    expect(data.ranking.data?.rows[1].inCohort).toBe(false);
    const again = await request(app).get('/perps/positioning/leaderboard?window=7d&by=volume').set('If-None-Match', res.headers.etag);
    expect(again.status).toBe(304);
    expect(mockLeaderboardWindow).not.toHaveBeenCalled();
  });

  it('leaves the cohort tag null, not false, when there is no members copy', async () => {
    keepCopies({ members: false });
    const [key, value] = await leaderboardView('30d', 'pnl', RANKING_30D_PNL);
    mockStore.set(key, value);
    const { app } = loadApp();
    const data = perpsPositioningLeaderboardSchema.parse((await request(app).get('/perps/positioning/leaderboard?window=30d&by=pnl')).body.data);
    expect(data.ranking.data?.rows.every((row) => row.inCohort === null)).toBe(true);
  });

  it('marks a ranking stale after two of its periods and keeps serving it', async () => {
    keepCopies();
    const [key, value] = await leaderboardView('7d', 'pnl', RANKING_30D_PNL, clock - 3 * 3_600_000);
    mockStore.set(key, value);
    const { app } = loadApp();
    const data = perpsPositioningLeaderboardSchema.parse((await request(app).get('/perps/positioning/leaderboard')).body.data);
    expect(data.window).toBe('7d');
    expect(data.by).toBe('pnl');
    expect(data.ranking).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.POSITIONING_LEADERBOARD_STALE] });
    expect(data.ranking.data).not.toBeNull();
  });

  it('is a 400 for a window or an order that is not offered', async () => {
    keepCopies();
    const { app } = loadApp();
    for (const query of ['window=1d', 'window=7d&by=trades', 'by=win_rate', 'window=ALL', 'window=7d&by=']) expect([query, (await request(app).get(`/perps/positioning/leaderboard?${query}`)).status]).toEqual([query, 400]);
  });

  it('serves the HIP-3 ranking ranked by the provider order, tagged, with its own 503 before the first computation', async () => {
    keepCopies();
    const cold = loadApp();
    const before = await request(cold.app).get('/perps/positioning/hip3-leaderboard');
    expect(before.status).toBe(503);
    expect(before.headers['retry-after']).toBe('5');
    expect(before.body.code).toBe('PERPS_POSITIONING_HIP3_LEADERBOARD_UNAVAILABLE');
    const { hip3LeaderboardViewOf } = await import('../../../src/services/perps/perps.positioning');
    const rows = HIP3_RANKING_ROWS.map((row, i) => (i === 1 ? { ...(row as object), trader: MEMBERS.rows[1].address } : row));
    const [key, value] = viewStoreEntry(POSITIONING_HIP3_VIEW_KEY, clock - 30_000, hip3LeaderboardViewOf(rows));
    mockStore.set(key, value);
    const { app } = loadApp();
    const res = await request(app).get('/perps/positioning/hip3-leaderboard');
    expect(res.status).toBe(200);
    const data = perpsPositioningHip3LeaderboardSchema.parse(res.body.data);
    expect(data.ranking.data?.rows.map((row) => row.rank)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(data.ranking.data?.rows[1]).toMatchObject({ address: MEMBERS.rows[1].address, inCohort: true });
    expect(mockHip3Leaderboard).not.toHaveBeenCalled();
  });

  it('is switched off by its own variable, the HIP-3 one apart from the six others', async () => {
    keepCopies();
    const [key, value] = await leaderboardView('7d', 'volume', RANKING_7D_VOLUME);
    mockStore.set(key, value);
    const { hip3LeaderboardViewOf } = await import('../../../src/services/perps/perps.positioning');
    const [hipKey, hipValue] = viewStoreEntry(POSITIONING_HIP3_VIEW_KEY, clock - 10_000, hip3LeaderboardViewOf(HIP3_RANKING_ROWS));
    mockStore.set(hipKey, hipValue);

    process.env.PERPS_POSITIONING_HIP3_LEADERBOARD_ENABLED = 'false';
    const first = loadApp();
    expect((await request(first.app).get('/perps/positioning/hip3-leaderboard')).status).toBe(503);
    expect((await request(first.app).get('/perps/positioning/leaderboard?window=7d&by=volume')).status).toBe(200);

    delete process.env.PERPS_POSITIONING_HIP3_LEADERBOARD_ENABLED;
    process.env.PERPS_POSITIONING_LEADERBOARD_ENABLED = 'false';
    const second = loadApp();
    expect((await request(second.app).get('/perps/positioning/leaderboard?window=7d&by=volume')).status).toBe(503);
    expect((await request(second.app).get('/perps/positioning/hip3-leaderboard')).status).toBe(200);
  });
});

describe('the keys the routes use', () => {
  it('are the ones the loop and the history read write', () => {
    expect(positioningHistoryKey(24)).toBe('perps:positioning:history:24:v1');
    expect(positioningCoinKey('BTC', 168)).toBe('perps:positioning:coin:BTC:168:v1');
    expect(POSITIONING_LAST_KEY).toBe('positioning:aggregate:last');
    expect(POSITIONING_MEMBERS_KEY).toBe('positioning:members');
    expect(address(1)).toMatch(/^0x0+1$/);
    expect(OI_AT).toBeGreaterThan(0);
  });
});
