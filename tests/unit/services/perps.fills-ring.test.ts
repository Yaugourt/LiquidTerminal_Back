import type { LargeTrade } from '../../../src/contracts/perps/order-flow';
import type { NormalizedFill } from '../../../src/types/fill-alerts.types';
import { LargeFillsRing } from '../../../src/services/perps/perps.fills-ring';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

let tid = 0;
function fill(overrides: Partial<NormalizedFill> = {}): NormalizedFill {
  tid += 1;
  const notionalUsd = overrides.notionalUsd ?? 150_000;
  return {
    source: 'perp', oid: tid, tid, wallet: '0xaaa', coin: 'BTC', px: 100, sz: notionalUsd / 100, notionalUsd, side: 'B',
    time: NOW, hash: '0xh', twapId: null, dir: 'Open Long', closedPnl: 0, ...overrides,
  };
}

const makeRing = (options: ConstructorParameters<typeof LargeFillsRing>[0] = {}): { ring: LargeFillsRing; clock: { now: number } } => {
  const clock = { now: NOW };
  return { ring: new LargeFillsRing({ now: () => clock.now, ...options }), clock };
};

const trade = (overrides: Partial<LargeTrade> = {}): LargeTrade => ({
  tid: 900_000 + (tid += 1), time: NOW - 60_000, coin: 'BTC', notionalUsd: 600_000, px: 100, takerSide: 'B', takerBasis: 'fee', liquidation: false, dir: 'Open Long', buyer: '0xb', seller: '0xs', ...overrides,
});

describe('the large-fills ring', () => {
  it('keeps a fill at or above the floor and drops one under it, without keeping anything of it', () => {
    const { ring } = makeRing();
    ring.offer([fill({ notionalUsd: 99_999.99 }), fill({ notionalUsd: 100_000 }), fill({ notionalUsd: NaN }), fill({ notionalUsd: 5 })]);
    expect(ring.size).toBe(1);
  });

  it('keeps perpetual markets only: native, HIP-3, not spot pairs or HIP-4 outcomes', () => {
    const { ring } = makeRing();
    ring.offer([fill({ coin: 'BTC' }), fill({ coin: 'xyz:GOLD' }), fill({ coin: '@107' }), fill({ coin: 'PURR/USDC' }), fill({ coin: '#123' })]);
    const coins: string[] = [];
    ring.scan(0, (slot) => coins.push(ring.coinOf(ring.coinIdAt(slot))));
    expect(coins).toEqual(['BTC', 'xyz:GOLD']);
  });

  it('counts a trade once: its two fills make one row, the second completing the first', () => {
    const { ring } = makeRing();
    const first = fill({ side: 'B', wallet: '0xbuyer', crossed: true });
    ring.offer([first]);
    ring.offer([{ ...first, side: 'A', wallet: '0xseller', crossed: false }]);
    expect(ring.size).toBe(1);
    const rows: LargeTrade[] = [];
    ring.scan(0, (slot) => rows.push(ring.tradeAt(slot)));
    expect(rows[0]).toMatchObject({ buyer: '0xbuyer', seller: '0xseller', takerSide: 'B', takerBasis: 'flag', dir: 'Open Long' });
  });

  it('reads the taker from `crossed` whichever fill comes first, and leaves it unknown without the flag', () => {
    const { ring } = makeRing();
    ring.offer([fill({ side: 'A', crossed: true })]); // the seller took: a taker sell
    ring.offer([fill({ side: 'B', crossed: false })]); // the buyer provided: the taker sold
    ring.offer([fill({ side: 'B' })]); // no flag
    const sides: Array<string | null> = [];
    ring.scan(0, (slot) => sides.push(ring.takerSideAt(slot)));
    expect(sides).toEqual(['A', 'A', null]);
  });

  it('does not store a liquidation flag it was not given', () => {
    const { ring } = makeRing();
    ring.offer([fill()]);
    let flag: boolean | null = true;
    ring.scan(0, (slot) => (flag = ring.liquidationAt(slot)));
    expect(flag).toBeNull();
  });

  it('ignores a fill older than its keeping time and one with no trade id or time', () => {
    const { ring } = makeRing();
    ring.offer([fill({ time: NOW - 25 * HOUR }), fill({ tid: NaN }), fill({ time: NaN as unknown as number })]);
    expect(ring.size).toBe(0);
  });

  it('keeps the rows in time order of arrival and evicts by the clock', () => {
    const { ring, clock } = makeRing();
    ring.offer([fill({ time: NOW - 23 * HOUR }), fill({ time: NOW - HOUR }), fill({ time: NOW })]);
    expect(ring.size).toBe(3);
    clock.now = NOW + 2 * HOUR; // the first is now 25 h old
    const times: number[] = [];
    ring.scan(0, (slot) => times.push(ring.timeAt(slot)));
    expect(times).toEqual([NOW - HOUR, NOW]);
    expect(ring.size).toBe(2);
  });

  it('is bounded by its row cap: the oldest row goes first, and the cap says so', () => {
    const { ring } = makeRing({ rowCap: 5 });
    for (let i = 0; i < 12; i++) ring.offer([fill({ time: NOW - (12 - i) * 1000 })]);
    expect(ring.size).toBe(5);
    expect(ring.oldestMs()).toBe(NOW - 5 * 1000);
    expect(ring.capHorizon()).toBe(NOW - 6 * 1000);
    const times: number[] = [];
    ring.scan(0, (slot) => times.push(ring.timeAt(slot)));
    expect(times).toEqual([5, 4, 3, 2, 1].map((n) => NOW - n * 1000));
  });

  it('a trade evicted by the cap can no longer be completed by its second fill (no stale slot is written)', () => {
    const { ring } = makeRing({ rowCap: 2 });
    const first = fill({ side: 'B', wallet: '0xfirst' });
    ring.offer([first, fill(), fill()]); // the first is evicted
    ring.offer([{ ...first, side: 'A', wallet: '0xlate' }]); // comes back as a new row, no crash, no corruption
    const wallets: Array<[string | null, string | null]> = [];
    ring.scan(0, (slot) => wallets.push([ring.tradeAt(slot).buyer, ring.tradeAt(slot).seller]));
    expect(wallets.length).toBe(2);
    expect(wallets.flat()).not.toContain('0xfirst');
  });

  it('holds a bounded amount of memory however many frames pass (the same cap, rows overwritten in place)', () => {
    const { ring } = makeRing({ rowCap: 1_000 });
    for (let i = 0; i < 20_000; i++) ring.offer([fill({ time: NOW - 1000 + (i % 1000) })]);
    expect(ring.size).toBe(1_000);
  });

  it('writes the Redis copy only when a large row changed', () => {
    const { ring } = makeRing();
    ring.offer([fill({ notionalUsd: 200_000 })]);
    expect(ring.takeDirtyLarge()).toBe(false);
    ring.offer([fill({ notionalUsd: 600_000 })]);
    expect(ring.takeDirtyLarge()).toBe(true);
    expect(ring.takeDirtyLarge()).toBe(false);
    ring.markLargeDirty();
    expect(ring.takeDirtyLarge()).toBe(true);
  });

  it('exports the newest large trades first, at most as many as asked', () => {
    const { ring } = makeRing();
    ring.offer([fill({ notionalUsd: 700_000, time: NOW - 3000 }), fill({ notionalUsd: 200_000, time: NOW - 2000 }), fill({ notionalUsd: 900_000, time: NOW - 1000 })]);
    expect(ring.exportTrades(500_000, 10).map((t) => t.notionalUsd)).toEqual([900_000, 700_000]);
    expect(ring.exportTrades(500_000, 1).map((t) => t.notionalUsd)).toEqual([900_000]);
  });

  describe('trades from elsewhere (the gap-fill, the Redis copy)', () => {
    it('merges them in time order, never overwriting what a row already knows, and completing what it lacks', () => {
      const { ring } = makeRing();
      const live = fill({ side: 'B', wallet: '0xlive', notionalUsd: 600_000, crossed: true, time: NOW - 1000 });
      ring.offer([live]);
      ring.merge([
        trade({ tid: live.tid, time: NOW - 1000, notionalUsd: 600_000, takerSide: 'A', takerBasis: 'fee', liquidation: true, buyer: '0xother', seller: '0xrest' }),
        trade({ tid: 5, time: NOW - 5000 }),
      ]);
      const rows: LargeTrade[] = [];
      ring.scan(0, (slot) => rows.push(ring.tradeAt(slot)));
      expect(rows.map((r) => r.tid)).toEqual([5, live.tid]);
      // The live row keeps its flag-read taker and its wallet; it takes the liquidation flag and the seller the REST row knew.
      expect(rows[1]).toMatchObject({ takerSide: 'B', takerBasis: 'flag', buyer: '0xlive', seller: '0xrest', liquidation: true });
    });

    it('drops merged trades under the floor, older than the keeping time, and past the cap (newest kept)', () => {
      const { ring } = makeRing({ rowCap: 3 });
      ring.merge([
        trade({ notionalUsd: 50_000 }),
        trade({ time: NOW - 30 * HOUR }),
        trade({ time: NOW - 4000 }),
        trade({ time: NOW - 3000 }),
        trade({ time: NOW - 2000 }),
        trade({ time: NOW - 1000 }),
      ]);
      expect(ring.size).toBe(3);
      expect(ring.oldestMs()).toBe(NOW - 3000);
      expect(ring.capHorizon()).toBe(NOW - 4000);
    });

    it('restarts from a Redis copy: the rows come back and the large span with them', () => {
      const first = makeRing().ring;
      first.offer([fill({ notionalUsd: 800_000, time: NOW - 1000, crossed: true })]);
      const copy = { trades: first.exportTrades(500_000, 100), sinceMs: NOW - 40 * 60_000, savedAt: NOW - 1000 };

      const restarted = makeRing().ring;
      restarted.restore(copy.trades, copy.sinceMs, copy.savedAt);
      expect(restarted.size).toBe(1);
      expect(restarted.largeSpanFromMs()).toBe(NOW - 40 * 60_000);
      expect(restarted.spanFromMs('small')).toBeNull();
    });
  });

  describe('what the ring holds in full (coverage)', () => {
    it('starts at the first connection and stays open while connected', () => {
      const { ring } = makeRing();
      expect(ring.isConnected()).toBe(false);
      ring.markConnected(NOW - 10 * 60_000);
      expect(ring.isConnected()).toBe(true);
      expect(ring.spanFromMs('small')).toBe(NOW - 10 * 60_000);
      ring.markConnected(NOW - 5 * 60_000); // told twice: still the same span
      expect(ring.spanFromMs('small')).toBe(NOW - 10 * 60_000);
    });

    it('joins a drop within the margin to the span before it and keeps a longer hole as a new span', () => {
      const { ring } = makeRing();
      ring.markConnected(NOW - 60 * 60_000);
      ring.markDisconnected(NOW - 30 * 60_000);
      expect(ring.isConnected()).toBe(false);
      expect(ring.receivedUntilMs()).toBe(NOW - 30 * 60_000);
      ring.markConnected(NOW - 30 * 60_000 + 20_000); // 20 s hole, within the 60 s margin: joined
      expect(ring.spanFromMs('small')).toBe(NOW - 60 * 60_000);

      ring.markDisconnected(NOW - 10 * 60_000);
      ring.markConnected(NOW - 5 * 60_000); // 5 min hole: the span starts again
      expect(ring.spanFromMs('small')).toBe(NOW - 5 * 60_000);
    });

    it('a gap-fill page extends the span back to its oldest row, and the next page of a longer hole rejoins it', () => {
      const { ring } = makeRing();
      ring.markConnected(NOW - 5 * 60_000);
      ring.extendSpan('large', NOW - 77 * 60_000);
      expect(ring.spanFromMs('large')).toBe(NOW - 77 * 60_000);
      expect(ring.spanFromMs('small')).toBe(NOW - 5 * 60_000);
      ring.extendSpan('large', NOW - 10 * 60_000); // not older than the span: nothing changes
      expect(ring.spanFromMs('large')).toBe(NOW - 77 * 60_000);
    });
  });
});
