/**
 * The blocks of GET /perps/order-flow, without I/O: what each says when its input is there, old, partial or
 * missing, the running orders' values (live book, estimate, no mid), and that a source being down never turns into
 * a zero.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { perpsOrderFlowSchema } from '../../../src/contracts/perps/order-flow';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildTwapView } from '../../../src/services/perps/perps.twap';
import { buildOrderFlow, closedBlock, fillsBlock, pnlBlock, runningBlock, twapBlock, type FillsInput, type RunningInput } from '../../../src/services/perps/perps.order-flow';
import { LargeFillsRing } from '../../../src/services/perps/perps.fills-ring';
import { parseClosedSummary, parsePnl } from '../../../src/services/perps/perps.order-flow-loops.service';
import type { IndexerTwap } from '../../../src/services/indexer/indexer-twaps.service';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';
import type { TwapLiveEntry, TwapLiveSnapshot } from '../../../src/types/twap-live.types';

jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, '../../fixtures/perps', name), 'utf8'));
const NOW = Date.UTC(2026, 11, 6, 11, 17, 0);
const MIN = 60_000;
const H = 3_600_000;

const twap = (over: Partial<IndexerTwap> & Pick<IndexerTwap, 'twapId'>): IndexerTwap => ({
  status: 'activated', coin: 'BTC', user: '0xabc', side: 'B', sz: 10, executedSz: 0, executedNtl: 0, minutes: 60, reduceOnly: false, randomize: false,
  startTime: new Date(NOW - 30 * MIN).toISOString().replace('Z', ''), updatedAt: new Date(NOW - 30 * MIN).toISOString().replace('Z', ''), ...over,
});
const viewOf = (running: IndexerTwap[], over: { cut?: boolean } = {}) => buildTwapView({ recent: [], running, recentCut: false, runningCut: over.cut ?? false, rowCap: 6_000, readAt: NOW - 20_000 });

const snapshot = (mids: Record<string, number>): PerpsSnapshot =>
  ({ perps: { rows: Object.entries(mids).map(([id, midPx]) => ({ id, midPx, markPx: midPx })) } }) as unknown as PerpsSnapshot;

const entry = (over: Partial<TwapLiveEntry> & Pick<TwapLiveEntry, 'twapId'>): TwapLiveEntry => ({ user: '0xabc', executedSz: 0, executedNtl: 0, fills: 0, lastFillAt: null, lastPx: null, exact: false, ...over });
const live = (entries: TwapLiveEntry[], connected = true): TwapLiveSnapshot => ({ entries, upstream: { connected, since: connected ? NOW - 5 * H : null }, at: NOW });

const running = (over: Partial<RunningInput> = {}): RunningInput => ({ view: viewOf([twap({ twapId: 1 })]), live: live([]), liveEnabled: true, snapshot: snapshot({ BTC: 100 }), ...over });

describe('the running block', () => {
  it('values an order from the live book: executed dollars as they were traded, the rest at the mid', () => {
    const b = runningBlock(running({ live: live([entry({ twapId: 1, executedSz: 4, executedNtl: 390, exact: true, fills: 7 })]) }), NOW);
    expect(b.status).toBe('ok');
    const order = b.data!.orders[0];
    expect(order).toMatchObject({ twapId: 1, market: 'BTC', isPerp: true, side: 'B', sz: 10, totalUsd: 1000, executedSz: 4, executedUsd: 390, remainingUsd: 600, pctDone: 0.4, exact: true, basis: 'live', midPx: 100 });
    expect(order.endsMs).toBe(NOW - 30 * MIN + 60 * MIN);
    expect(b.data!.perp).toMatchObject({ orders: 1, buys: 1, sells: 0, remainingUsd: 600, buyRemainingUsd: 600, withoutMid: 0, exact: 1 });
  });

  it('estimates an order the live book does not follow from the time elapsed, and never calls that exact', () => {
    const b = runningBlock(running({ live: live([]) }), NOW);
    expect(b.data!.orders[0]).toMatchObject({ basis: 'estimate', exact: false, pctDone: 0.5, executedSz: 5, executedUsd: 500, remainingUsd: 500 });
  });

  it('does not trust a live entry that is another wallet\'s order', () => {
    const b = runningBlock(running({ live: live([entry({ twapId: 1, user: '0xother', executedSz: 9, exact: true })]) }), NOW);
    expect(b.data!.orders[0].basis).toBe('estimate');
  });

  it('keeps an order past its end in the list at 100 % until the source drops it, never above', () => {
    const b = runningBlock(running({ view: viewOf([twap({ twapId: 1, startTime: new Date(NOW - 3 * H).toISOString().replace('Z', '') })]), live: live([]) }), NOW);
    expect(b.data!.orders[0]).toMatchObject({ pctDone: 1, remainingUsd: 0 });
  });

  it('counts an order with no mid apart (no dollar figure, never 0), perp or spot, and ranks it after the others', () => {
    const view = viewOf([twap({ twapId: 1 }), twap({ twapId: 2, coin: '@107', sz: 1000 }), twap({ twapId: 3, coin: 'xyz:GOLD', side: 'A', sz: 1 })]);
    const b = runningBlock(running({ view, snapshot: snapshot({ BTC: 100 }), live: live([]) }), NOW);
    expect(b.data!.orders.map((o) => o.twapId)).toEqual([1, 2, 3]);
    expect(b.data!.orders[1]).toMatchObject({ isPerp: false, totalUsd: null, remainingUsd: null, midPx: null });
    expect(b.data!.perp).toMatchObject({ orders: 2, withoutMid: 1, sells: 1 });
    expect(b.data!.spot).toMatchObject({ orders: 1, withoutMid: 1, remainingUsd: 0 });
  });

  it('prices a spot order from the last slice the live book saw', () => {
    const view = viewOf([twap({ twapId: 2, coin: '@107', sz: 1000 })]);
    const b = runningBlock(running({ view, live: live([entry({ twapId: 2, executedSz: 100, executedNtl: 250, lastPx: 2.5, exact: true })]) }), NOW);
    expect(b.data!.orders[0]).toMatchObject({ midPx: 2.5, totalUsd: 2500, remainingUsd: 2250, executedUsd: 250 });
  });

  it('lists the 50 largest by what is left and still counts all of them in the totals', () => {
    const view = viewOf(Array.from({ length: 70 }, (_, i) => twap({ twapId: i + 1, sz: i + 1 })));
    const b = runningBlock(running({ view, live: live([]) }), NOW);
    expect(b.data!.orders).toHaveLength(50);
    expect(b.data!.orders[0].twapId).toBe(70);
    expect(b.data!.perp.orders).toBe(70);
  });

  it('says the amounts are estimates when the live book is off or has no upstream: partial, with the reason', () => {
    expect(runningBlock(running({ liveEnabled: false, live: null }), NOW)).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.ORDER_FLOW_TWAP_LIVE_OFF] });
    expect(runningBlock(running({ live: live([], false) }), NOW)).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.ORDER_FLOW_TWAP_LIVE_DOWN] });
  });

  it('is stale with an old view, partial when the source holds more running orders than the view keeps', () => {
    const old = viewOf([twap({ twapId: 1 })]);
    expect(runningBlock(running({ view: old }), NOW + 10 * MIN).status).toBe('stale');
    expect(runningBlock(running({ view: { ...old, ordersComplete: false } }), NOW)).toMatchObject({ status: 'partial', reasons: expect.arrayContaining([PERPS_REASON.ORDER_FLOW_TWAP_ORDERS_TRUNCATED]) });
  });

  it('is unavailable with no view (the reason is the TWAP copy\'s) or with a view from before the orders existed', () => {
    expect(runningBlock(running({ view: null }), NOW)).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.TWAP_NO_COPY] });
    const before = { ...viewOf([twap({ twapId: 1 })]), orders: [] };
    expect(runningBlock(running({ view: before }), NOW)).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.ORDER_FLOW_TWAP_ORDERS_MISSING] });
  });

  it('is ok with no running order at all (the source says none)', () => {
    const b = runningBlock(running({ view: viewOf([]) }), NOW);
    expect(b).toMatchObject({ status: 'ok' });
    expect(b.data).toMatchObject({ perp: { orders: 0, remainingUsd: 0 }, orders: [] });
  });
});

describe('the fills block', () => {
  const NOW_F = 1_800_000_000_000;
  let tid = 0;
  const fill = (o: Partial<NormalizedFill> = {}): NormalizedFill => {
    tid += 1;
    return { source: 'perp', oid: tid, tid, wallet: '0xa', coin: 'BTC', px: 100, sz: 1_500, notionalUsd: 150_000, side: 'B', time: NOW_F - MIN, hash: '0x', twapId: null, dir: null, closedPnl: 0, ...o };
  };
  const input = (o: Partial<FillsInput> & { since?: number; large?: number } = {}): FillsInput => {
    const ring = new LargeFillsRing({ now: () => NOW_F });
    if (o.since !== undefined) ring.markConnected(o.since);
    if (o.large !== undefined) ring.extendSpan('large', o.large);
    return { ring, started: true, feed: { connected: true, downSinceMs: null }, downTooLong: false, ...o };
  };

  it('is unavailable with no feed, and when the feed never connected', () => {
    expect(fillsBlock(input({ started: false }), '24h', NOW_F)).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.ORDER_FLOW_FILLS_NO_FEED] });
    expect(fillsBlock(input({ feed: { connected: false, downSinceMs: null } }), '24h', NOW_F)).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.ORDER_FLOW_FILLS_FEED_DOWN] });
  });

  it('is partial with the reason while the ring holds only part of the window, and says from when', () => {
    const i = input({ since: NOW_F - 20 * MIN });
    i.ring.offer([fill({ crossed: true })]);
    const b = fillsBlock(i, '24h', NOW_F);
    expect(b.status).toBe('partial');
    expect(b.reasons).toEqual(expect.arrayContaining([PERPS_REASON.ORDER_FLOW_FILLS_COVERAGE_PARTIAL, PERPS_REASON.ORDER_FLOW_FILLS_LIQUIDATION_UNKNOWN]));
    expect(b.data!.coverage).toMatchObject({ complete: false, fromMs: NOW_F - 20 * MIN });
    expect(b.source).toEqual(['hypedexer']);
  });

  it('is ok once the window is held and the taker is known; liquidations being unknown is a reason, not a downgrade', () => {
    const i = input({ since: NOW_F - 25 * H, large: NOW_F - 25 * H });
    i.ring.offer([fill({ crossed: true })]);
    const b = fillsBlock(i, '24h', NOW_F);
    expect(b.status).toBe('ok');
    expect(b.reasons).toEqual([PERPS_REASON.ORDER_FLOW_FILLS_LIQUIDATION_UNKNOWN]);
    expect(b.data!.classes[0]).toMatchObject({ count: 1, takerBuyShare: 1 });
  });

  it('is partial when no trade says who took (the frame carries no `crossed`), and the share is null', () => {
    const i = input({ since: NOW_F - 25 * H, large: NOW_F - 25 * H });
    i.ring.offer([fill()]);
    const b = fillsBlock(i, '24h', NOW_F);
    expect(b.status).toBe('partial');
    expect(b.reasons).toContain(PERPS_REASON.ORDER_FLOW_FILLS_TAKER_UNKNOWN);
    expect(b.data!.classes[0].takerBuyShare).toBeNull();
  });

  it('is stale when the feed has been down too long, and reads as of the moment it went down', () => {
    const i = input({ since: NOW_F - 25 * H, large: NOW_F - 25 * H, feed: { connected: false, downSinceMs: NOW_F - 9 * MIN }, downTooLong: true });
    i.ring.offer([fill({ crossed: true })]);
    i.ring.markDisconnected(NOW_F - 9 * MIN);
    const b = fillsBlock(i, '24h', NOW_F);
    expect(b).toMatchObject({ status: 'stale', readAt: NOW_F - 9 * MIN });
    expect(b.reasons).toContain(PERPS_REASON.ORDER_FLOW_FILLS_FEED_DOWN);
  });

  it('is partial when the row cap dropped trades inside the window', () => {
    const ring = new LargeFillsRing({ now: () => NOW_F, rowCap: 2 });
    ring.markConnected(NOW_F - 25 * H);
    ring.extendSpan('large', NOW_F - 25 * H);
    for (let k = 0; k < 4; k++) ring.offer([fill({ crossed: true, time: NOW_F - (5 - k) * MIN })]);
    const b = fillsBlock({ ring, started: true, feed: { connected: true, downSinceMs: null }, downTooLong: false }, '24h', NOW_F);
    expect(b.status).toBe('partial');
    expect(b.reasons).toContain(PERPS_REASON.ORDER_FLOW_FILLS_RING_CAPPED);
  });
});

describe('the closed trades and the daily result', () => {
  const closedCopy = (at: number, windows: 'both' | 'day' | 'none' = 'both') => ({
    readAt: at,
    windows: {
      '24h': windows === 'none' ? null : { readAt: at, summary: parseClosedSummary(fixture('order-flow-closed-24h-2026-12-06.json'))! },
      all: windows === 'both' ? { readAt: at, summary: parseClosedSummary(fixture('order-flow-closed-all-2026-12-06.json'))! } : null,
    },
  });

  it('serves the summaries with the time they were read', () => {
    const b = closedBlock(closedCopy(NOW - MIN), NOW);
    expect(b).toMatchObject({ status: 'ok', readAt: NOW - MIN, source: ['hypedexer'] });
    expect(b.data!['24h']!.totalTrades).toBe(606_430);
  });

  it('is stale after 15 minutes, partial with a window missing, unavailable with no copy or nothing in it', () => {
    expect(closedBlock(closedCopy(NOW - 16 * MIN), NOW)).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.ORDER_FLOW_CLOSED_STALE] });
    expect(closedBlock(closedCopy(NOW - MIN, 'day'), NOW)).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.ORDER_FLOW_CLOSED_WINDOW_MISSING] });
    expect(closedBlock(null, NOW)).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.ORDER_FLOW_CLOSED_NO_COPY] });
    expect(closedBlock(closedCopy(NOW, 'none'), NOW).status).toBe('unavailable');
  });

  it('says why the daily result is missing: off (its switch), no copy yet, and keeps a copy read before the switch went off', () => {
    const copy = parsePnl(fixture('order-flow-daily-pnl-2026-12-06.json'), NOW - H)!;
    expect(pnlBlock(null, false, NOW)).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.ORDER_FLOW_PNL_OFF] });
    expect(pnlBlock(null, true, NOW)).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.ORDER_FLOW_PNL_NO_COPY] });
    expect(pnlBlock(copy, false, NOW).status).toBe('ok');
    expect(pnlBlock(copy, true, NOW + 20 * H)).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.ORDER_FLOW_PNL_STALE] });
  });

  it('works out the best and worst complete day, the markets that gained and lost most, and leaves the day in progress out of the extremes', () => {
    const copy = parsePnl(fixture('order-flow-daily-pnl-2026-12-06.json'), NOW)!;
    const data = pnlBlock(copy, true, NOW).data!;
    const complete = copy.days.filter((d) => !d.partial);
    expect(data.best!.pnlUsd).toBe(Math.max(...complete.map((d) => d.pnlUsd)));
    expect(data.worst!.pnlUsd).toBe(Math.min(...complete.map((d) => d.pnlUsd)));
    expect(data.best!.partial).toBe(false);
    expect(data.markets).toBe(copy.coins.length);
    expect(data.topGainers.every((c) => c.pnlUsd > 0)).toBe(true);
    expect(data.topGainers.map((c) => c.pnlUsd)).toEqual([...data.topGainers.map((c) => c.pnlUsd)].sort((a, b) => b - a));
    expect(data.topLosers.map((c) => c.pnlUsd)).toEqual([...data.topLosers.map((c) => c.pnlUsd)].sort((a, b) => a - b));
    expect(data.totalPnlUsd).toBeCloseTo(copy.coins.reduce((s, c) => s + c.pnlUsd, 0), 6);
  });
});

describe('the whole answer', () => {
  it('parses with the contract with every source down, each block saying why', () => {
    const feed: FillsInput = { ring: new LargeFillsRing(), started: false, feed: { connected: false, downSinceMs: null }, downTooLong: false };
    const answer = buildOrderFlow({ fills: feed, running: running({ view: null }), closed: null, pnl: null, pnlEnabled: false, twap: twapBlock(null, NOW) }, '24h', NOW);
    expect(perpsOrderFlowSchema.parse(answer)).toBeTruthy();
    expect([answer.twap, answer.running, answer.fills, answer.closed, answer.pnl].map((b) => b.status)).toEqual(['unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable']);
    expect(answer.pnl.reasons).toEqual([PERPS_REASON.ORDER_FLOW_PNL_OFF]);
  });

  it('has the TWAP block the Overview has: the same view, the same figures', () => {
    const view = viewOf([twap({ twapId: 1 })]);
    expect(twapBlock(view, NOW)).toMatchObject({ status: 'ok', readAt: view.readAt, data: { running: 1 } });
  });
});
