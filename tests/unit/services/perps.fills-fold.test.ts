import { readFileSync } from 'fs';
import { join } from 'path';
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';
import { foldFills } from '../../../src/services/perps/perps.fills-fold';
import { LargeFillsRing } from '../../../src/services/perps/perps.fills-ring';
import { tradesFromRestFills } from '../../../src/services/perps/perps.fills-rest';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 3_600_000;
const CONNECTED = { connected: true, downSinceMs: null };

let tid = 0;
function fill(overrides: Partial<NormalizedFill> = {}): NormalizedFill {
  tid += 1;
  const notionalUsd = overrides.notionalUsd ?? 150_000;
  return { source: 'perp', oid: tid, tid, wallet: '0xaaa', coin: 'BTC', px: 100, sz: notionalUsd / 100, notionalUsd, side: 'B', time: NOW - MIN, hash: '0xh', twapId: null, dir: 'Open Long', closedPnl: 0, ...overrides };
}

function ringConnectedSince(ms: number): LargeFillsRing {
  const ring = new LargeFillsRing({ now: () => NOW });
  ring.markConnected(ms);
  return ring;
}

describe('the fills fold', () => {
  it('counts each trade once per class it reaches, the classes being nested ($1M is also $500k and $100k)', () => {
    const ring = ringConnectedSince(NOW - 30 * HOUR);
    ring.extendSpan('large', NOW - 30 * HOUR);
    ring.offer([fill({ notionalUsd: 150_000 }), fill({ notionalUsd: 600_000 }), fill({ notionalUsd: 1_200_000 })]);
    const data = foldFills(ring, '24h', NOW, CONNECTED);
    expect(data.classes.map((c) => [c.floorUsd, c.count, c.volumeUsd])).toEqual([
      [100_000, 3, 1_950_000],
      [500_000, 2, 1_800_000],
      [1_000_000, 1, 1_200_000],
    ]);
  });

  it('does not count a trade twice when both its fills arrive (one frame or two)', () => {
    const ring = ringConnectedSince(NOW - 30 * HOUR);
    const buy = fill({ side: 'B', notionalUsd: 400_000, crossed: true, wallet: '0xb' });
    ring.offer([buy, { ...buy, side: 'A', crossed: false, wallet: '0xs' }]); // same frame
    const other = fill({ side: 'A', notionalUsd: 300_000, crossed: true, wallet: '0xs2' });
    ring.offer([other]);
    ring.offer([{ ...other, side: 'B', crossed: false, wallet: '0xb2' }]); // the next frame
    const smallest = foldFills(ring, '24h', NOW, CONNECTED).classes[0];
    expect(smallest.count).toBe(2);
    expect(smallest.volumeUsd).toBe(700_000);
    expect(smallest.takerBuy).toEqual({ count: 1, usd: 400_000 });
    expect(smallest.takerSell).toEqual({ count: 1, usd: 300_000 });
  });

  it('puts every trade in exactly one group, so the groups add up to the class', () => {
    const ring = ringConnectedSince(NOW - 30 * HOUR);
    ring.offer([
      fill({ side: 'B', crossed: true }), // taker buy
      fill({ side: 'A', crossed: true }), // taker sell
      fill({ side: 'B' }), // taker unknown
    ]);
    ring.merge([{ tid: 7_000_001, time: NOW - 5000, coin: 'ETH', notionalUsd: 250_000, px: 1, takerSide: 'A', takerBasis: 'fee', liquidation: true, dir: null, buyer: null, seller: null }]);
    const c = foldFills(ring, '24h', NOW, CONNECTED).classes[0];
    expect(c.takerBuy.count + c.takerSell.count + c.liquidation.count + c.unclassified.count).toBe(c.count);
    expect(c.takerBuy.usd + c.takerSell.usd + c.liquidation.usd + c.unclassified.usd).toBeCloseTo(c.volumeUsd, 6);
    expect(c.liquidation.count).toBe(1);
    expect(c.unclassified.count).toBe(1);
    expect(c.takerBuyShare).toBe(0.5);
  });

  it('keeps the share null, not 0, when no trade says who took', () => {
    const ring = ringConnectedSince(NOW - 30 * HOUR);
    ring.offer([fill(), fill()]);
    const data = foldFills(ring, '24h', NOW, CONNECTED);
    expect(data.classes[0].takerBuyShare).toBeNull();
    expect(data.coverage.classification).toMatchObject({ taker: 'unavailable', liquidation: 'unavailable', trades: 2, takerKnown: 0, liquidationKnown: 0 });
    expect(data.classes[0].liquidationUnknown.count).toBe(2);
  });

  it('tells the classification is partial when only some rows know', () => {
    const ring = ringConnectedSince(NOW - 30 * HOUR);
    ring.offer([fill({ crossed: true }), fill()]);
    expect(foldFills(ring, '24h', NOW, CONNECTED).coverage.classification.taker).toBe('partial');
  });

  it('cuts the window: one hour sees the last hour only, and the biggest and the newest come with it', () => {
    const ring = ringConnectedSince(NOW - 30 * HOUR);
    ring.offer([
      fill({ time: NOW - 5 * HOUR, notionalUsd: 900_000, coin: 'ETH' }),
      fill({ time: NOW - 30 * MIN, notionalUsd: 200_000, coin: 'BTC' }),
      fill({ time: NOW - 10 * MIN, notionalUsd: 300_000, coin: 'BTC' }),
    ]);
    const hour = foldFills(ring, '1h', NOW, CONNECTED).classes[0];
    expect(hour.count).toBe(2);
    expect(hour.largest?.notionalUsd).toBe(300_000);
    expect(hour.newest.map((t) => t.notionalUsd)).toEqual([300_000, 200_000]);
    expect(hour.firstMs).toBe(NOW - 30 * MIN);
    expect(hour.lastMs).toBe(NOW - 10 * MIN);
    expect(foldFills(ring, '24h', NOW, CONNECTED).classes[0].count).toBe(3);
  });

  it('ranks the markets by dollars, ten at most, ties by name', () => {
    const ring = ringConnectedSince(NOW - 30 * HOUR);
    for (let i = 0; i < 12; i++) ring.offer([fill({ coin: `C${String(i).padStart(2, '0')}`, notionalUsd: 100_000 + i * 1000 })]);
    ring.offer([fill({ coin: 'BTC', notionalUsd: 500_000, side: 'B', crossed: true })]);
    const top = foldFills(ring, '24h', NOW, CONNECTED).classes[0].topCoins;
    expect(top).toHaveLength(10);
    expect(top[0]).toMatchObject({ coin: 'BTC', count: 1, volumeUsd: 500_000, takerBuyUsd: 500_000, takerSellUsd: 0 });
    expect(top[1].coin).toBe('C11');
  });

  it('lists the newest 50 trades newest first', () => {
    const ring = ringConnectedSince(NOW - 30 * HOUR);
    for (let i = 0; i < 80; i++) ring.offer([fill({ time: NOW - (80 - i) * 1000 })]);
    const newest = foldFills(ring, '24h', NOW, CONNECTED).classes[0].newest;
    expect(newest).toHaveLength(50);
    expect(newest[0].time).toBe(NOW - 1000);
    expect(newest[49].time).toBe(NOW - 50 * 1000);
  });

  describe('coverage', () => {
    it('says the window is not complete when the ring started recently, and from when it holds it', () => {
      const ring = ringConnectedSince(NOW - 20 * MIN);
      ring.offer([fill()]);
      const data = foldFills(ring, '24h', NOW, CONNECTED);
      expect(data.coverage.complete).toBe(false);
      expect(data.coverage.fromMs).toBe(NOW - 20 * MIN);
      expect(data.coverage.windowFromMs).toBe(NOW - 24 * HOUR);
      expect(data.coverage.classes[0]).toEqual({ floorUsd: 100_000, fromMs: NOW - 20 * MIN, complete: false });
    });

    it('does not count what the ring cannot vouch for: a row older than the class span is left out of that class', () => {
      const ring = ringConnectedSince(NOW - 20 * MIN);
      ring.merge([{ tid: 1, time: NOW - 2 * HOUR, coin: 'BTC', notionalUsd: 150_000, px: 1, takerSide: null, takerBasis: null, liquidation: null, dir: null, buyer: null, seller: null }]);
      ring.offer([fill({ time: NOW - 5 * MIN })]);
      expect(foldFills(ring, '24h', NOW, CONNECTED).classes[0].count).toBe(1);
    });

    it('lets the large classes reach further back than the smallest one (Redis copy, longer gap-fill)', () => {
      const ring = ringConnectedSince(NOW - 20 * MIN);
      ring.extendSpan('large', NOW - 77 * MIN);
      const data = foldFills(ring, '24h', NOW, CONNECTED);
      expect(data.coverage.classes.map((c) => c.fromMs)).toEqual([NOW - 20 * MIN, NOW - 77 * MIN, NOW - 77 * MIN]);
    });

    it('is complete once the spans reach the start of the window', () => {
      const ring = ringConnectedSince(NOW - 25 * HOUR);
      ring.extendSpan('large', NOW - 25 * HOUR);
      expect(foldFills(ring, '24h', NOW, CONNECTED).coverage.complete).toBe(true);
      expect(foldFills(ringConnectedSince(NOW - 90 * MIN), '1h', NOW, CONNECTED).coverage.complete).toBe(true);
    });

    it('ends at the moment the feed went down, not now', () => {
      const ring = ringConnectedSince(NOW - 2 * HOUR);
      ring.markDisconnected(NOW - 10 * MIN);
      const data = foldFills(ring, '24h', NOW, { connected: false, downSinceMs: NOW - 10 * MIN });
      expect(data.coverage).toMatchObject({ connected: false, toMs: NOW - 10 * MIN });
    });

    it('moves the start forward when the row cap, not the clock, dropped trades', () => {
      const ring = new LargeFillsRing({ now: () => NOW, rowCap: 3 });
      ring.markConnected(NOW - 30 * HOUR);
      for (let i = 0; i < 6; i++) ring.offer([fill({ time: NOW - (6 - i) * MIN })]);
      const data = foldFills(ring, '24h', NOW, CONNECTED);
      expect(data.coverage.ring).toMatchObject({ trades: 3, rowCap: 3, capped: true });
      expect(data.coverage.complete).toBe(false);
      expect(data.classes[0].count).toBe(3);
    });
  });

  describe('on recorded rows (the provider list, 2026-12-06)', () => {
    const recorded = JSON.parse(readFileSync(join(__dirname, '../../fixtures/perps/order-flow-fills-2026-12-06.json'), 'utf8')) as { data: unknown[] };

    it('folds the two rows of each trade into one trade, the taker being the row that pays the higher fee rate', () => {
      const { trades, skipped } = tradesFromRestFills(recorded.data);
      expect(skipped).toBe(0);
      expect(trades).toHaveLength(9);
      const eth = trades.find((t) => t.coin === 'ETH');
      expect(eth).toMatchObject({ takerSide: 'B', takerBasis: 'fee', liquidation: false });
      expect(eth?.notionalUsd).toBeCloseTo(403_257.126, 2);
      const hype = trades.find((t) => t.coin === 'HYPE');
      expect(hype?.takerSide).toBe('A'); // the seller paid 50.37 on 111,945, the buyer was paid
    });

    it('marks the liquidation trades and counts them apart in the fold', () => {
      const { trades } = tradesFromRestFills(recorded.data);
      expect(trades.filter((t) => t.liquidation).map((t) => t.coin)).toEqual(['BTC', 'BTC', 'BTC']);
      const recordedNow = Date.parse('2026-12-06T11:20:00Z');
      const replay = new LargeFillsRing({ now: () => recordedNow });
      replay.markConnected(recordedNow - 2 * HOUR);
      replay.extendSpan('large', recordedNow - 2 * HOUR);
      replay.merge(trades);
      const data = foldFills(replay, '24h', recordedNow, { connected: true, downSinceMs: null });
      const smallest = data.classes[0];
      expect(smallest.count).toBe(9);
      expect(smallest.liquidation.count).toBe(3);
      expect(smallest.takerBuy.count + smallest.takerSell.count + smallest.liquidation.count + smallest.unclassified.count).toBe(9);
      expect(smallest.topCoins[0].coin).toBe('BTC');
      expect(data.coverage.classification).toMatchObject({ taker: 'known', liquidation: 'known', takerInferred: 9 });
    });
  });
});
