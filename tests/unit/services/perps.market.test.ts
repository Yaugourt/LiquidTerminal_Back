/**
 * The blocks of the market page, without I/O: the market's row and rank, its large trades folded over the recorded
 * Order flow trades (the markets' folds add up to the whole ring's), its TWAPs tallied over the recorded TWAP rows
 * (the markets' tallies add up to the whole view's), the closed and journal blocks with their reasons, and what a
 * missing copy or a source that is down says (never a zero).
 */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { readFileSync } from 'fs';
import { join } from 'path';
import { MARKET_EVENTS_LIMIT, MARKET_EVENTS_TTL_S, MARKET_RUNNING_ROWS } from '../../../src/constants/perps.market';
import { marketEventsDataSchema, perpsMarketSchema, type MarketEventsCopy } from '../../../src/contracts/perps/market';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { twapViewSchema } from '../../../src/contracts/perps/twap';
import type { IndexerTwap } from '../../../src/services/indexer/indexer-twaps.service';
import { buildMarketPage, eventsBlock, rankOf, rowBlock, twapsBlock } from '../../../src/services/perps/perps.market';
import { foldFills } from '../../../src/services/perps/perps.fills-fold';
import { tradesFromRestFills } from '../../../src/services/perps/perps.fills-rest';
import { LargeFillsRing } from '../../../src/services/perps/perps.fills-ring';
import { runningBlock } from '../../../src/services/perps/perps.order-flow';
import { buildTwapView } from '../../../src/services/perps/perps.twap';
import type { TwapLiveEntry, TwapLiveSnapshot } from '../../../src/types/twap-live.types';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { handSnapshot, market } from '../../fixtures/perps/oi-inputs';
import { twapRows } from '../../fixtures/perps/twap-inputs';

const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, '../../fixtures/perps', name), 'utf8'));
const NOW = Date.parse('2026-12-06T11:20:00Z');
const MIN = 60_000;
const H = 3_600_000;
const FEED = { connected: true, downSinceMs: null };

/** The ring of the recorded trades (2026-12-06), held for the last two hours. */
function recordedRing(): LargeFillsRing {
  const ring = new LargeFillsRing({ now: () => NOW });
  ring.markConnected(NOW - 2 * H);
  ring.extendSpan('large', NOW - 2 * H);
  ring.merge(tradesFromRestFills((fixture('order-flow-fills-2026-12-06.json') as { data: unknown[] }).data).trades);
  return ring;
}

describe('the market row and its rank', () => {
  let snapshot: PerpsSnapshot;
  beforeAll(async () => {
    snapshot = await handSnapshot([
      market('BTC', { v: 9_000_000, oi: 5_000_000 }),
      market('ETH', { v: 9_000_000, oi: 3_000_000 }),
      market('SOL', { v: 1_000_000, oi: 1_000_000 }),
      market('xyz:SP500', { v: 4_000_000, oi: 2_000_000 }),
      market('xyz:GOLD', { v: 4_000_000, oi: 6_000_000 }),
      market('xyz:NONE', { v: 4_000_000, oi: 0 }),
    ]);
  });

  it('ranks within the market\'s own DEX, a tie sharing the better place, and gives the share of the DEX\'s open interest', () => {
    const rows = snapshot.perps.rows;
    const byId = (id: string) => rows.find((row) => row.id === id)!;
    expect(rankOf(rows, byId('BTC'))).toMatchObject({ dex: 'native', markets: 3, volumeRank: 1, volumeRanked: 3, oiRank: 1, oiRanked: 3 });
    expect(rankOf(rows, byId('ETH'))).toMatchObject({ volumeRank: 1, oiRank: 2 });
    expect(rankOf(rows, byId('SOL'))).toMatchObject({ volumeRank: 3, oiRank: 3 });
    const sp = rankOf(rows, byId('xyz:SP500'));
    expect(sp).toMatchObject({ dex: 'xyz', markets: 3, volumeRank: 1, oiRank: 2 });
    expect(sp.oiShareOfDex).toBeCloseTo(2 / 8, 6);
  });

  it('builds the row block with the volume over open interest, and null (not 0) when open interest is 0', () => {
    expect(rowBlock(snapshot, 'BTC').data?.volumeOverOi).toBeCloseTo(9 / 5, 6);
    expect(rowBlock(snapshot, 'xyz:NONE').data?.volumeOverOi).toBeNull();
    expect(rowBlock(snapshot, 'BTC')).toMatchObject({ status: snapshot.status, source: expect.arrayContaining(['hyperliquid']) });
  });

  it('is unavailable with no snapshot, and says so when the snapshot does not list the market', () => {
    expect(rowBlock(null, 'BTC')).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.NATIVE_NO_COPY, PERPS_REASON.HIP3_NO_COPY] });
    expect(rowBlock(snapshot, 'GONE')).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.MARKET_ROW_MISSING] });
  });

  it('carries the snapshot\'s own standing: a source missing makes the row partial with its reason', async () => {
    const natives = await handSnapshot([market('BTC')]);
    expect(rowBlock(natives, 'BTC')).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.HIP3_NO_COPY] });
  });
});

describe('the large trades of one market, on the recorded trades', () => {
  it('folds one market\'s trades only: BTC has 4 recorded trades (3 liquidations), xyz:SP500 one, HYPE one', () => {
    const ring = recordedRing();
    const btc = foldFills(ring, '24h', NOW, FEED, 'BTC');
    expect(btc.classes[0].count).toBe(4);
    expect(btc.classes[0].liquidation.count).toBe(3);
    expect(btc.classes[0].topCoins.map((c) => c.coin)).toEqual(['BTC']);
    expect(btc.coverage.classification.trades).toBe(4);
    expect(foldFills(ring, '24h', NOW, FEED, 'xyz:SP500').classes[0].count).toBe(1);
    expect(foldFills(ring, '24h', NOW, FEED, 'HYPE').classes[0].count).toBe(1);
  });

  it('adds up: the markets\' folds sum to the whole ring\'s, class by class, in count and dollars', () => {
    const ring = recordedRing();
    const whole = foldFills(ring, '24h', NOW, FEED);
    const markets = whole.classes[0].topCoins.map((c) => c.coin);
    expect(markets.length).toBeGreaterThan(3);
    for (const [index, wholeClass] of whole.classes.entries()) {
      const parts = markets.map((id) => foldFills(ring, '24h', NOW, FEED, id).classes[index]);
      expect(parts.reduce((sum, p) => sum + p.count, 0)).toBe(wholeClass.count);
      expect(parts.reduce((sum, p) => sum + p.volumeUsd, 0)).toBeCloseTo(wholeClass.volumeUsd, 4);
      expect(parts.reduce((sum, p) => sum + p.liquidation.count, 0)).toBe(wholeClass.liquidation.count);
      expect(parts.reduce((sum, p) => sum + p.takerBuy.usd, 0)).toBeCloseTo(wholeClass.takerBuy.usd, 4);
    }
  });

  it('matches a market whatever the case of its spelling, and is an honest zero for a market with no trade', () => {
    const ring = recordedRing();
    expect(foldFills(ring, '24h', NOW, FEED, 'XYZ:sp500').classes[0].count).toBe(1);
    const none = foldFills(ring, '24h', NOW, FEED, 'DOGE');
    expect(none.classes.map((c) => c.count)).toEqual([0, 0, 0]);
    expect(none.classes[0].largest).toBeNull();
    expect(none.classes[0].takerBuyShare).toBeNull();
  });

  it('keeps the coverage of the ring: a market\'s fold is no more complete than the ring is', () => {
    const ring = new LargeFillsRing({ now: () => NOW });
    ring.markConnected(NOW - 20 * MIN);
    const data = foldFills(ring, '24h', NOW, FEED, 'BTC');
    expect(data.coverage.complete).toBe(false);
    expect(data.coverage.fromMs).toBe(NOW - 20 * MIN);
  });
});

describe('the TWAPs of one market', () => {
  const twap = (over: Partial<IndexerTwap> & Pick<IndexerTwap, 'twapId'>): IndexerTwap => ({
    status: 'activated', coin: 'BTC', user: '0xabc', side: 'B', sz: 10, executedSz: 0, executedNtl: 0, minutes: 60, reduceOnly: false, randomize: false,
    startTime: new Date(NOW - 30 * MIN).toISOString().replace('Z', ''), updatedAt: new Date(NOW - 30 * MIN).toISOString().replace('Z', ''), ...over,
  });
  const entry = (over: Partial<TwapLiveEntry> & Pick<TwapLiveEntry, 'twapId'>): TwapLiveEntry => ({ user: '0xabc', executedSz: 0, executedNtl: 0, fills: 0, lastFillAt: null, lastPx: null, exact: false, ...over });
  const live = (entries: TwapLiveEntry[], connected = true): TwapLiveSnapshot => ({ entries, upstream: { connected, since: connected ? NOW - 5 * H : null }, at: NOW });
  const snap = (mids: Record<string, number>): PerpsSnapshot => ({ perps: { rows: Object.entries(mids).map(([id, midPx]) => ({ id, midPx, markPx: midPx })) } }) as unknown as PerpsSnapshot;
  const input = (view: ReturnType<typeof buildTwapView> | null, over: Partial<Parameters<typeof twapsBlock>[0]> = {}): Parameters<typeof twapsBlock>[0] => ({ view, live: live([]), liveEnabled: true, snapshot: snap({ BTC: 100, 'xyz:SP500': 5_000 }), ...over });
  const READ_AT = NOW - 20_000;
  const source = (recent: IndexerTwap[], running: IndexerTwap[] = [], cut = false) => ({ recent, running, recentCut: cut, runningCut: false, rowCap: 6_000, readAt: READ_AT });

  it('tallies by market on the generated day, and the markets add up to the whole view (every status, order, wallet and dollar)', () => {
    const rows = twapRows(1_800, READ_AT);
    const view = buildTwapView(source(rows.slice(0, 1_700), rows.slice(1_700)));
    expect(view.markets).not.toBeNull();
    const markets = view.markets!;
    for (const key of Object.keys(view.byStatus) as Array<keyof typeof view.byStatus>) {
      expect(markets.reduce((sum, m) => sum + m.byStatus[key].n, 0)).toBe(view.byStatus[key].n);
      expect(markets.reduce((sum, m) => sum + m.byStatus[key].usd, 0)).toBeCloseTo(view.byStatus[key].usd, 3);
    }
    expect(markets.reduce((sum, m) => sum + m.running, 0)).toBe(view.running);
    expect(markets.reduce((sum, m) => sum + m.orders, 0)).toBe(view.flow.orders);
    expect(markets.reduce((sum, m) => sum + m.boughtUsd, 0)).toBeCloseTo(view.flow.boughtUsd, 3);
    expect(markets.reduce((sum, m) => sum + m.soldUsd, 0)).toBeCloseTo(view.flow.soldUsd, 3);
    // A wallet that trades two markets counts once in each market and once in the whole: the sum is at least the whole.
    expect(markets.reduce((sum, m) => sum + m.users, 0)).toBeGreaterThanOrEqual(view.flow.users);
    expect(markets.every((m) => !m.id.startsWith('@') && !m.id.startsWith('#') && !m.id.includes('/'))).toBe(true);
    expect(twapViewSchema.parse(JSON.parse(JSON.stringify(view)))).toEqual(view);
  });

  it('lists the running orders of the recorded rows by market: BTC has 2, xyz:XYZ100 1, and no spot pair is a market', () => {
    const running = (fixture('order-flow-twaps-running-2026-12-06.json') as { running: IndexerTwap[] }).running;
    const view = buildTwapView(source([], running));
    const block = twapsBlock(input(view, { snapshot: snap({ BTC: 100, 'xyz:XYZ100': 1_000 }) }), 'BTC', NOW);
    expect(block.data).toMatchObject({ running: 2 });
    expect(block.data?.orders).toHaveLength(2);
    expect(twapsBlock(input(view), 'xyz:xyz100', NOW).data?.running).toBe(1);
    expect(view.markets!.map((m) => m.id)).not.toContain('@142');
    expect(twapsBlock(input(view), '@142', NOW).data?.running).toBe(0);
  });

  it('values the orders as the Order flow tab does: the market\'s figures are the whole tab\'s for the same orders', () => {
    const view = buildTwapView(source([], [twap({ twapId: 1, sz: 10 }), twap({ twapId: 2, sz: 20, side: 'A' })]));
    const withLive = input(view, { live: live([entry({ twapId: 1, executedSz: 4, executedNtl: 390, exact: true, fills: 7 })]) });
    const market = twapsBlock(withLive, 'BTC', NOW);
    const tab = runningBlock(withLive, NOW);
    expect(market.data?.remaining).toEqual(tab.data?.perp);
    expect(market.data?.orders).toEqual(tab.data?.orders);
    expect(market.data?.orders[0]).toMatchObject({ twapId: 2, basis: 'estimate' });
    expect(market.data?.orders[1]).toMatchObject({ twapId: 1, basis: 'live', exact: true, remainingUsd: 600 });
  });

  it('a market with no TWAP is a true zero (the source answered), never a missing block', () => {
    const view = buildTwapView(source([twap({ twapId: 9, status: 'finished', coin: 'ETH', executedNtl: 500 })]));
    const block = twapsBlock(input(view), 'BTC', NOW);
    expect(block.status).toBe('ok');
    expect(block.data).toMatchObject({ started: 0, running: 0, executedUsd: 0, orders: [], flow: { orders: 0, users: 0, netUsd: 0 } });
    expect(twapsBlock(input(view), 'ETH', NOW).data).toMatchObject({ started: 1, executedUsd: 500, flow: { orders: 1, users: 1, boughtUsd: 500, soldUsd: 0, netUsd: 500 } });
  });

  it('is unavailable with no copy, and with a copy from before the tally existed (it is not "no TWAP")', () => {
    expect(twapsBlock(input(null), 'BTC', NOW)).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.TWAP_NO_COPY] });
    const view = buildTwapView(source([twap({ twapId: 1, status: 'finished' })]));
    const old = twapViewSchema.parse(JSON.parse(JSON.stringify({ ...view, markets: undefined })));
    expect(old.markets).toBeNull();
    expect(twapsBlock(input(old), 'BTC', NOW)).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.MARKET_TWAPS_TALLY_MISSING] });
  });

  it('says partial when the source was cut, when the view keeps fewer orders than the source has, and when the live book is off or down for a market with running orders', () => {
    const cut = buildTwapView(source([twap({ twapId: 1, status: 'finished' })], [twap({ twapId: 2 })], true));
    expect(twapsBlock(input(cut), 'BTC', NOW)).toMatchObject({ status: 'partial', reasons: expect.arrayContaining([PERPS_REASON.TWAP_ROWS_TRUNCATED]) });
    const view = buildTwapView(source([], [twap({ twapId: 2 })]));
    expect(twapsBlock(input({ ...view, ordersComplete: false }), 'BTC', NOW)).toMatchObject({ status: 'partial', reasons: expect.arrayContaining([PERPS_REASON.ORDER_FLOW_TWAP_ORDERS_TRUNCATED]) });
    expect(twapsBlock(input(view, { liveEnabled: false, live: null }), 'BTC', NOW)).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.ORDER_FLOW_TWAP_LIVE_OFF] });
    expect(twapsBlock(input(view, { live: live([], false) }), 'BTC', NOW)).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.ORDER_FLOW_TWAP_LIVE_DOWN] });
    // A market with nothing running does not need the live book: no reason for it.
    expect(twapsBlock(input(view, { liveEnabled: false, live: null }), 'ETH', NOW)).toMatchObject({ status: 'ok', reasons: [] });
  });

  it('is stale with an old view, and lists at most 50 running orders while counting them all', () => {
    const view = buildTwapView(source([], Array.from({ length: 70 }, (_, i) => twap({ twapId: i + 1, sz: i + 1 }))));
    const block = twapsBlock(input(view), 'BTC', NOW);
    expect(block.data?.orders).toHaveLength(MARKET_RUNNING_ROWS);
    expect(block.data?.running).toBe(70);
    expect(block.data?.remaining.orders).toBe(70);
    expect(twapsBlock(input(view), 'BTC', NOW + 10 * MIN).status).toBe('stale');
  });
});

describe('the journal block', () => {
  const copy = (computedAt: number, rows: MarketEventsCopy['rows'] = [{ time: NOW - H, kind: 'leverage', from: '20', to: '10' }]): MarketEventsCopy => ({ computedAt, rows });

  it('is ok with a read of the minute, says when the journal began, and never shows more than 20', () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ time: NOW - i * MIN, kind: 'cap_hit' as const, from: null, to: String(i) }));
    const block = eventsBlock(copy(NOW - 10_000, rows), NOW - 5 * 86_400_000, NOW);
    expect(block).toMatchObject({ status: 'ok', reasons: [], source: ['liquidterminal'] });
    expect(marketEventsDataSchema.parse(block.data).rows).toHaveLength(MARKET_EVENTS_LIMIT);
    expect(block.data?.since).toBe(NOW - 5 * 86_400_000);
  });

  it('is partial before the tracker has begun (an empty list says nothing yet), stale after two periods, unavailable with no read', () => {
    expect(eventsBlock(copy(NOW), null, NOW)).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.MARKET_EVENTS_NOT_STARTED], data: { since: null } });
    expect(eventsBlock(copy(NOW - 2 * MARKET_EVENTS_TTL_S * 1000 - 1), NOW - H, NOW)).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.MARKET_EVENTS_STALE] });
    expect(eventsBlock(null, NOW - H, NOW)).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.MARKET_EVENTS_NO_DATA] });
  });
});

describe('the whole page', () => {
  it('parses with the contract with every source down: each block says why, none is a zero', () => {
    const page = buildMarketPage({
      id: 'BTC',
      window: '24h',
      now: NOW,
      snapshot: null,
      fills: { ring: new LargeFillsRing({ now: () => NOW }), started: false, feed: { connected: false, downSinceMs: null }, downTooLong: false },
      twaps: { view: null, live: null, liveEnabled: false, snapshot: null },
      closed: null,
      closedEnabled: false,
      events: null,
      eventsSince: null,
    });
    const parsed = perpsMarketSchema.parse(JSON.parse(JSON.stringify(page)));
    for (const block of [parsed.row, parsed.trades, parsed.twaps, parsed.closed, parsed.events]) {
      expect(block.status).toBe('unavailable');
      expect(block.data).toBeNull();
      expect(block.reasons.length).toBeGreaterThan(0);
    }
    expect(parsed.closed.reasons).toEqual([PERPS_REASON.MARKET_CLOSED_OFF]);
  });
});
