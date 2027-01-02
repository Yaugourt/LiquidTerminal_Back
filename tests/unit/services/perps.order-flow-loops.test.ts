/**
 * The two slow reads of the Order flow tab: what a pass reads (and how many calls), what it makes of the provider's
 * answers (recorded 2026-12-06), what a failure keeps, and the switches (daily result off by default: no call at all).
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/services/indexer/indexer-overview.service', () => ({ IndexerOverviewService: { getInstance: () => ({ getDailyPnl10d: jest.fn() }) } }));
jest.mock('../../../src/clients/hypedexer/rest/completed-trades/completed-trades.client', () => ({ HypeDexerCompletedTradesClient: { getInstance: () => ({ getSummary: jest.fn() }) } }));
jest.mock('../../../src/services/indexer/indexer-fills.service', () => ({ IndexerFillsService: { getInstance: () => ({}) } }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { ORDER_FLOW_CLOSED_EVERY_MS, ORDER_FLOW_CLOSED_KEY, ORDER_FLOW_CLOSED_REDIS_TTL_S, ORDER_FLOW_PNL_KEY } from '../../../src/constants/perps.order-flow';
import { closedCopySchema, pnlCopySchema } from '../../../src/contracts/perps/order-flow';
import { PerpsOrderFlowLoopsService, closedReader, parseClosedSummary, parsePnl, pnlReader } from '../../../src/services/perps/perps.order-flow-loops.service';
import type { ReferenceLoopDeps } from '../../../src/services/perps/perps.reference.service';

const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, '../../fixtures/perps', name), 'utf8'));
const DAY = fixture('order-flow-closed-24h-2026-12-06.json');
const ALL = fixture('order-flow-closed-all-2026-12-06.json');
const PNL = fixture('order-flow-daily-pnl-2026-12-06.json');
const T0 = Date.UTC(2026, 11, 6, 11, 17, 0);

describe('the completed-trades summary', () => {
  it('reads the recorded 24 h answer: totals, the long share, the markets, and what the provider calls the average result', () => {
    const summary = parseClosedSummary(DAY)!;
    expect(summary).toMatchObject({ totalTrades: 606_430, totalFeesUsd: 3_463_937.903010535, totalVolumeUsd: 17_508_919_688.968452, avgPnlPct: -0.06629038989661722 });
    expect(summary.long.count + summary.short.count).toBe(606_430);
    expect(summary.longShare).toBeCloseTo(307_527 / 606_430, 10);
    expect(summary.topCoins[0]).toEqual({ coin: 'BTC', trades: 150_347, pnlUsd: -5_858_174.498204997, volumeUsd: 8_793_826_033.148228 });
    expect(summary.avgDurationS).toBeCloseTo(49_274.815, 2);
  });

  it('leaves out an average duration that is not a duration of a closed trade (the all-time figure was 391 years)', () => {
    const summary = parseClosedSummary(ALL)!;
    expect(summary.totalTrades).toBe(140_487_510);
    expect(summary.avgDurationS).toBeNull();
  });

  it('is null for an answer that is not a summary, and keeps spot and HIP-4 rows out of the markets', () => {
    expect(parseClosedSummary({ data: {} })).toBeNull();
    expect(parseClosedSummary(null)).toBeNull();
    expect(parseClosedSummary({ data: { total_trades: 1, total_pnl: 2, top_coins: [{ coin: '@5', trade_count: 1, total_pnl: 1, total_volume: 1 }, { coin: 'BTC', trade_count: 1, total_pnl: 1, total_volume: 1 }] } })!.topCoins.map((c) => c.coin)).toEqual(['BTC']);
  });
});

describe('closedReader', () => {
  it('makes two calls, the last 24 hours and all time, the first from `now` minus a day', async () => {
    const summary = jest.fn(async (params: { start_time?: string }) => (params.start_time ? DAY : ALL));
    const copy = await closedReader({ summary })(null, T0);
    expect(summary.mock.calls.map(([p]) => p)).toEqual([{ start_time: new Date(T0 - 24 * 3_600_000).toISOString() }, {}]);
    expect(closedCopySchema.parse(copy)).toMatchObject({ readAt: T0, windows: { '24h': { readAt: T0 }, all: { readAt: T0 } } });
  });

  it('keeps the previous summary of a window that failed, and fails when both do', async () => {
    const previous = await closedReader({ summary: async (p) => (p.start_time ? DAY : ALL) })(null, T0 - 300_000);
    const copy = await closedReader({ summary: async (p) => (p.start_time ? Promise.reject(new Error('402')) : ALL) })(previous, T0);
    expect(copy.windows['24h']?.readAt).toBe(T0 - 300_000);
    expect(copy.windows.all?.readAt).toBe(T0);
    await expect(closedReader({ summary: async () => Promise.reject(new Error('402')) })(previous, T0)).rejects.toThrow('402');
    await expect(closedReader({ summary: async () => ({ data: {} }) })(null, T0)).rejects.toThrow('no usable figure');
  });
});

describe('the daily result', () => {
  it('sums each UTC day and each market, flags the day in progress, and keeps perpetual markets only', () => {
    const copy = parsePnl(PNL, T0)!;
    expect(pnlCopySchema.parse(copy)).toBeTruthy();
    expect(copy.days.map((d) => d.date)).toEqual(['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']);
    expect(copy.days.filter((d) => d.partial).map((d) => d.date)).toEqual(['2026-12-06']);
    expect(copy.days[0].markets).toBe(8);
    const rows = (PNL as { data: Array<{ date: string; pnl: number }> }).data;
    expect(copy.days[0].pnlUsd).toBeCloseTo(rows.filter((r) => r.date === '2026-11-27').reduce((sum, r) => sum + r.pnl, 0), 6);
    expect(copy.rows).toBe(80);
    expect(copy.coins.find((c) => c.coin === 'BTC')).toBeTruthy();
  });

  it('skips unreadable rows and is null with none usable', () => {
    expect(parsePnl({ data: [{ date: 'x', coin: 'BTC', pnl: 1 }, { date: '2026-12-01', coin: '@5', pnl: 1 }, { date: '2026-12-01', coin: 'BTC' }] }, T0)).toBeNull();
    expect(parsePnl({ data: 'nope' }, T0)).toBeNull();
    expect(parsePnl({ data: [{ date: '2026-12-01', coin: 'BTC', pnl: 3 }, { date: '2026-12-01', coin: '@5', pnl: 1 }] }, T0)!.rows).toBe(1);
  });

  it('throws on an answer with no usable row, so the last copy stays', async () => {
    await expect(pnlReader(async () => ({ data: [] }))(null, T0)).rejects.toThrow('no usable row');
    expect((await pnlReader(async () => PNL)(null, T0)).readAt).toBe(T0);
  });
});

describe('PerpsOrderFlowLoopsService', () => {
  function service() {
    const clock = { now: T0 };
    const store = new Map<string, string>();
    const sets: Array<{ key: string; ttl: number }> = [];
    const deps: ReferenceLoopDeps = {
      store: { get: async (key) => store.get(key) ?? null, set: async (key, value, ttl) => (store.set(key, value), void sets.push({ key, ttl })) },
      lock: async (_key, _ttl, run) => (await run(), true),
      now: () => clock.now,
    };
    const closed = jest.fn(async (_p: unknown, now: number) => closedCopySchema.parse({ readAt: now, windows: { '24h': { readAt: now, summary: parseClosedSummary(DAY) }, all: null } }));
    const pnl = jest.fn(async (_p: unknown, now: number) => parsePnl(PNL, now)!);
    return { svc: new PerpsOrderFlowLoopsService(deps, { closed, pnl }), closed, pnl, store, sets, clock };
  }
  afterEach(() => {
    delete process.env.PERPS_ORDER_FLOW_ENABLED;
    delete process.env.PERPS_ORDER_FLOW_DAILY_PNL_ENABLED;
    jest.useRealTimers();
  });

  it('reads the closed trades at start and keeps the copy in Redis with its time to live; the daily result is off by default and costs no call', async () => {
    jest.useFakeTimers();
    const h = service();
    h.svc.startPolling();
    await jest.advanceTimersByTimeAsync(1);
    h.svc.stopPolling();
    expect(h.closed).toHaveBeenCalledTimes(1);
    expect(h.pnl).not.toHaveBeenCalled();
    expect(h.sets).toEqual([{ key: ORDER_FLOW_CLOSED_KEY, ttl: ORDER_FLOW_CLOSED_REDIS_TTL_S }]);
    expect(closedCopySchema.parse(JSON.parse(h.store.get(ORDER_FLOW_CLOSED_KEY)!)).readAt).toBe(T0);
  });

  it('reads the daily result too only with its own switch', async () => {
    jest.useFakeTimers();
    process.env.PERPS_ORDER_FLOW_DAILY_PNL_ENABLED = 'true';
    const h = service();
    h.svc.startPolling();
    await jest.advanceTimersByTimeAsync(1);
    h.svc.stopPolling();
    expect(h.pnl).toHaveBeenCalledTimes(1);
    expect(h.store.has(ORDER_FLOW_PNL_KEY)).toBe(true);
    expect(PerpsOrderFlowLoopsService.dailyPnlEnabled()).toBe(true);
  });

  it('makes no call at all with PERPS_ORDER_FLOW_ENABLED=false, whatever the other switch says', async () => {
    jest.useFakeTimers();
    process.env.PERPS_ORDER_FLOW_ENABLED = 'false';
    process.env.PERPS_ORDER_FLOW_DAILY_PNL_ENABLED = 'true';
    const h = service();
    h.svc.startPolling();
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.closed).not.toHaveBeenCalled();
    expect(h.pnl).not.toHaveBeenCalled();
  });

  it('reads again once the copy is five minutes old, and not before; a failed pass keeps the last copy', async () => {
    jest.useFakeTimers();
    const h = service();
    h.svc.startPolling();
    await jest.advanceTimersByTimeAsync(1);
    h.clock.now = T0 + ORDER_FLOW_CLOSED_EVERY_MS - 1;
    await jest.advanceTimersByTimeAsync(60_000);
    expect(h.closed).toHaveBeenCalledTimes(1);
    h.clock.now = T0 + ORDER_FLOW_CLOSED_EVERY_MS + 1;
    h.closed.mockRejectedValueOnce(new Error('402'));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(h.closed).toHaveBeenCalledTimes(2);
    expect(closedCopySchema.parse(JSON.parse(h.store.get(ORDER_FLOW_CLOSED_KEY)!)).readAt).toBe(T0);
    h.svc.stopPolling();
  });
});
