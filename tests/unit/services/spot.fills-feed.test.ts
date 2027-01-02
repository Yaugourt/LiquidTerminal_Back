/**
 * The spot trades kept from the live fills: one line a trade, both sides, a line sent twice, a reconnection, a restart,
 * a Redis that does not answer, and the bounds.
 */
import {
  SPOT_FILLS_COVERAGE_KEY,
  SPOT_FILLS_GAPS_KEPT,
  SPOT_FILLS_LARGE_KEY,
  SPOT_FILLS_LATEST_KEY,
  SPOT_FILLS_SAVE_EVERY_MS,
  SPOT_LARGE_TRADES_ROW_CAP,
  SPOT_LATEST_TRADES_KEPT,
} from '../../../src/constants/spot';
import { SpotFillsCoverage, SpotLatestTrades, spotTradeOf } from '../../../src/services/spot/section/spot.fills';
import { FakeStore, feedHarness, settle, spotFill } from '../../fixtures/spot/fills';
import { NOW } from '../../fixtures/spot/market';

const MIN = 60_000;
/** HYPE/USDC at 20: 600 of it is $12,000, a large trade. */
const LARGE = 600;

afterEach(() => {
  delete process.env.SPOT_ENABLED;
  delete process.env.SPOT_FILLS_ENABLED;
});

describe('spot fills: the switches', () => {
  it.each(['SPOT_ENABLED', 'SPOT_FILLS_ENABLED'])('follows nothing and reads nothing with %s=false', async (name) => {
    process.env[name] = 'false';
    const h = feedHarness();
    await h.listen();
    expect(h.feed.isOn()).toBe(false);
    expect(h.client.start).not.toHaveBeenCalled();
    expect(h.client.fillCbs.size).toBe(0);
    expect(h.modelRead).not.toHaveBeenCalled();
    expect(h.store.get).not.toHaveBeenCalled();
    expect(h.store.set).not.toHaveBeenCalled();
  });

  it('starts once and lets go of the shared socket when stopped', async () => {
    const h = feedHarness();
    h.feed.start();
    h.feed.start();
    await settle();
    expect(h.client.start).toHaveBeenCalledTimes(1);
    expect(h.client.fillCbs.size).toBe(1);
    h.feed.stop();
    expect(h.client.stop).toHaveBeenCalledTimes(1);
    expect(h.client.fillCbs.size).toBe(0);
    expect(h.client.connCbs.size).toBe(0);
  });
});

describe('spot fills: one line a trade', () => {
  it('keeps one line for the two fills of a trade, with the side that took and both wallets in the large ones', async () => {
    const h = feedHarness();
    await h.listen();
    const buy = spotFill('@107', { sz: LARGE, wallet: '0xb', side: 'B', crossed: false });
    const sell = { ...buy, wallet: '0xs', side: 'A' as const, crossed: true };
    h.client.fills([buy, sell]);

    expect(h.feed.latestTrades('@107')).toEqual([{ tid: buy.tid, time: NOW, px: 20, sz: LARGE, takerSide: 'A', buyer: '0xb', seller: '0xs' }]);
    expect(h.feed.largeTrades(0)).toEqual([expect.objectContaining({ tid: buy.tid, coin: '@107', notionalUsd: 12_000, px: 20, takerSide: 'A', takerBasis: 'flag', buyer: '0xb', seller: '0xs', liquidation: null, dir: null })]);
    h.feed.stop();
  });

  it('keeps one line when a fill is sent again, and when the second side comes in a later frame', async () => {
    const h = feedHarness();
    await h.listen();
    const buy = spotFill('@107', { sz: LARGE });
    h.client.fills([buy]);
    h.client.fills([buy]);
    h.client.fills([{ ...buy, wallet: '0xs', side: 'A', crossed: false }]);
    expect(h.feed.latestTrades('@107')).toHaveLength(1);
    expect(h.feed.latestTrades('@107')[0]).toMatchObject({ takerSide: 'B', buyer: '0xbuyer', seller: '0xs' });
    expect(h.feed.largeTrades(0)).toHaveLength(1);
    h.feed.stop();
  });

  it('says no side when the fills do not say who took', async () => {
    const h = feedHarness();
    await h.listen();
    h.client.fills([spotFill('@107', { crossed: undefined })]);
    expect(h.feed.latestTrades('@107')[0].takerSide).toBeNull();
    h.feed.stop();
  });

  it('reads the time of a fill given as text', async () => {
    const h = feedHarness();
    await h.listen();
    h.client.fills([spotFill('@107', { time: '2026-03-10T11:59:00.123456' }), spotFill('@142', { time: 'soon' })]);
    expect(h.feed.latestTrades('@107')[0].time).toBe(NOW - MIN + 123);
    expect(h.feed.latestTrades('@142')).toEqual([]);
    h.feed.stop();
  });
});

describe('spot fills: which fills and which are large', () => {
  it('keeps only the listed pairs: no perpetual, no outcome, no unknown pair, no pair of the removed token', async () => {
    const h = feedHarness();
    await h.listen();
    h.client.fills([
      spotFill('BTC', { source: 'perp', sz: 1_000 }),
      spotFill('#12', { source: 'perp', sz: 1_000 }),
      spotFill('@999', { sz: 1_000 }),
      spotFill('@4', { sz: 1_000 }),
      spotFill('@5', { sz: 1_000 }),
    ]);
    for (const coin of ['BTC', '#12', '@999', '@4', '@5']) expect(h.feed.latestTrades(coin)).toEqual([]);
    expect(h.feed.largeTrades(0)).toEqual([]);
    h.feed.stop();
  });

  it('sizes a trade in dollars at the price of its quote token, and never one whose quote has no price', async () => {
    const h = feedHarness();
    await h.listen();
    // @207 is quoted in a token worth $0.5: 15,000 of it is $7,500, 30,000 is $15,000.
    h.client.fills([spotFill('@207', { px: 40, sz: 375 }), spotFill('@207', { px: 40, sz: 750 }), spotFill('@9', { px: 1, sz: 1_000_000 })]);
    expect(h.feed.latestTrades('@207')).toHaveLength(2);
    expect(h.feed.latestTrades('@9')).toHaveLength(1);
    expect(h.feed.largeTrades(0).map((t) => [t.coin, t.notionalUsd, t.px])).toEqual([['@207', 15_000, 40]]);
    h.feed.stop();
  });

  it('gives the large trades asked for, the newest first', async () => {
    const h = feedHarness();
    await h.listen();
    h.client.fills([spotFill('@107', { sz: LARGE, time: NOW - 2 * MIN }), spotFill('@107', { sz: LARGE, time: NOW - MIN })]);
    expect(h.feed.largeTrades(0).map((t) => t.time)).toEqual([NOW - MIN, NOW - 2 * MIN]);
    expect(h.feed.largeTrades(NOW - MIN)).toHaveLength(1);
    h.feed.stop();
  });

  it('keeps the newest trades of a pair, whatever the order they come in', () => {
    const latest = new SpotLatestTrades();
    const times = Array.from({ length: 50 }, (_, i) => NOW + ((i * 17) % 50));
    times.forEach((time, i) => latest.add('@1', spotTradeOf(spotFill('@1', { tid: i + 1 }), time)));
    expect(latest.of('@1')).toHaveLength(SPOT_LATEST_TRADES_KEPT);
    expect(latest.of('@1').map((t) => t.time)).toEqual(Array.from({ length: SPOT_LATEST_TRADES_KEPT }, (_, i) => NOW + 49 - i));
  });

  it('forgets a pair that is no longer listed', async () => {
    const h = feedHarness();
    await h.listen();
    h.client.fills([spotFill('@107'), spotFill('@142')]);
    const full = await h.modelRead.getMockImplementation()!();
    h.modelRead.mockResolvedValue({ ...full!, pairs: full!.pairs.filter((pair) => pair.coin !== '@142') });
    await h.run(MIN);
    expect(h.feed.latestTrades('@107')).toHaveLength(1);
    expect(h.feed.latestTrades('@142')).toEqual([]);
    h.feed.stop();
  });

  it('keeps nothing before it knows the pairs, and does not say it was listening', async () => {
    const h = feedHarness();
    h.modelRead.mockResolvedValue(null);
    await h.listen();
    h.client.fills([spotFill('@107')]);
    expect(h.feed.latestTrades('@107')).toEqual([]);
    expect(h.feed.seen()).toEqual({ since: null, deafSince: null, holes: [] });
    h.feed.stop();
  });

  it('keeps a failure of its own from the other consumers of the socket', async () => {
    const h = feedHarness();
    await h.listen();
    expect(() => h.client.fills([null as never])).not.toThrow();
    h.client.fills([spotFill('@107')]);
    expect(h.feed.latestTrades('@107')).toHaveLength(1);
    h.feed.stop();
  });
});

describe('spot fills: what it covers', () => {
  it('runs from the moment it listens, with a hole for every time the socket was down', async () => {
    const h = feedHarness();
    await h.listen();
    expect(h.feed.seen()).toEqual({ since: NOW, deafSince: null, holes: [] });

    h.client.setConnected(false, NOW + MIN);
    expect(h.feed.seen()).toEqual({ since: NOW, deafSince: NOW + MIN, holes: [{ fromMs: NOW + MIN, toMs: null }] });

    h.clock.now = NOW + 3 * MIN;
    h.client.setConnected(true, h.clock.now);
    expect(h.feed.seen()).toEqual({ since: NOW, deafSince: null, holes: [{ fromMs: NOW + MIN, toMs: NOW + 3 * MIN }] });
    h.feed.stop();
  });

  it('adds nothing twice when the socket sends again after a reconnection', async () => {
    const h = feedHarness();
    await h.listen();
    const fill = spotFill('@107', { sz: LARGE });
    h.client.fills([fill]);
    h.client.setConnected(false, NOW + MIN);
    h.client.setConnected(true, NOW + 2 * MIN);
    h.client.fills([fill]);
    expect(h.feed.latestTrades('@107')).toHaveLength(1);
    expect(h.feed.largeTrades(0)).toHaveLength(1);
    h.feed.stop();
  });

  it('lets go of the holes past what it keeps, and then covers from after the last one let go', () => {
    const coverage = new SpotFillsCoverage();
    coverage.listening(NOW);
    for (let i = 1; i <= SPOT_FILLS_GAPS_KEPT + 2; i++) {
      coverage.deaf(NOW + i * MIN);
      coverage.listening(NOW + i * MIN + 1_000);
    }
    const copy = coverage.copy(NOW + 500 * MIN)!;
    expect(copy.gaps).toHaveLength(SPOT_FILLS_GAPS_KEPT);
    expect(copy.since).toBe(NOW + 2 * MIN + 1_000);
  });
});

describe('spot fills: the copies and a restart', () => {
  it('writes every five minutes, only what changed', async () => {
    const h = feedHarness();
    await h.listen();
    h.client.fills([spotFill('@107', { sz: LARGE }), spotFill('@142', { px: 100 })]);
    h.store.set.mockClear();
    h.store.hashSet.mockClear();

    await h.run(SPOT_FILLS_SAVE_EVERY_MS - MIN);
    expect(h.store.hashSet).not.toHaveBeenCalled();

    await h.run(MIN);
    expect(Object.keys(h.store.hashSet.mock.calls[0][1]).sort()).toEqual(['@107', '@142']);
    expect(h.store.set.mock.calls.map((call) => call[0])).toEqual([SPOT_FILLS_LARGE_KEY, SPOT_FILLS_COVERAGE_KEY]);

    h.store.set.mockClear();
    h.store.hashSet.mockClear();
    h.client.fills([spotFill('@142', { px: 100 })]);
    await h.run(SPOT_FILLS_SAVE_EVERY_MS);
    expect(Object.keys(h.store.hashSet.mock.calls[0][1])).toEqual(['@142']);
    expect(h.store.set.mock.calls.map((call) => call[0])).toEqual([SPOT_FILLS_COVERAGE_KEY]);
    h.feed.stop();
  });

  it('gives back after a restart what was written, the time between them a hole', async () => {
    const first = feedHarness();
    await first.listen();
    const large = spotFill('@107', { sz: LARGE });
    first.client.fills([large, spotFill('@142', { px: 100 })]);
    await first.run(SPOT_FILLS_SAVE_EVERY_MS);
    const written = first.clock.now;
    first.feed.stop();

    const second = feedHarness({ store: first.store, now: written + 10 * MIN });
    await second.listen();
    expect(second.feed.latestTrades('@107')).toEqual(first.feed.latestTrades('@107'));
    expect(second.feed.latestTrades('@142')).toEqual(first.feed.latestTrades('@142'));
    expect(second.feed.largeTrades(0)).toEqual(first.feed.largeTrades(0));
    expect(second.feed.seen()).toEqual({ since: NOW, deafSince: null, holes: [{ fromMs: written, toMs: written + 10 * MIN }] });

    // A trade both processes saw stays one line.
    second.client.fills([large]);
    expect(second.feed.latestTrades('@107')).toHaveLength(1);
    expect(second.feed.largeTrades(0)).toHaveLength(1);
    second.feed.stop();
  });

  it('writes nothing over the copies before it has read them, and keeps what came in meanwhile', async () => {
    const first = feedHarness();
    await first.listen();
    first.client.fills([spotFill('@107', { sz: LARGE })]);
    await first.run(SPOT_FILLS_SAVE_EVERY_MS);
    first.feed.stop();
    const before = new Map(first.store.values);

    first.store.down = true;
    const second = feedHarness({ store: first.store, now: first.clock.now + MIN });
    const listenedAt = second.clock.now;
    second.store.set.mockClear();
    second.store.hashSet.mockClear();
    await second.listen();
    second.client.fills([spotFill('@107', { sz: LARGE, time: listenedAt })]);
    await second.run(SPOT_FILLS_SAVE_EVERY_MS);
    expect(second.store.set).not.toHaveBeenCalled();
    expect(second.store.hashSet).not.toHaveBeenCalled();
    expect(new Map(second.store.values)).toEqual(before);

    second.store.down = false;
    await second.run(MIN);
    expect(second.feed.latestTrades('@107')).toHaveLength(2);
    expect(second.feed.largeTrades(0)).toHaveLength(2);
    expect(second.feed.seen()).toEqual({ since: NOW, deafSince: null, holes: [{ fromMs: first.clock.now, toMs: listenedAt }] });
    second.feed.stop();
  });

  it('writes again what Redis refused, and does not say it covers more than it wrote', async () => {
    const h = feedHarness();
    await h.listen();
    await h.run(SPOT_FILLS_SAVE_EVERY_MS);
    const coverage = h.store.values.get(SPOT_FILLS_COVERAGE_KEY);
    h.client.fills([spotFill('@107', { sz: LARGE })]);

    h.store.down = true;
    await h.run(SPOT_FILLS_SAVE_EVERY_MS);
    expect(h.store.values.get(SPOT_FILLS_COVERAGE_KEY)).toBe(coverage);

    h.store.down = false;
    await h.run(SPOT_FILLS_SAVE_EVERY_MS);
    expect(h.store.hashes.get(SPOT_FILLS_LATEST_KEY)?.has('@107')).toBe(true);
    expect(JSON.parse(h.store.values.get(SPOT_FILLS_LARGE_KEY)!)).toHaveLength(1);
    expect(JSON.parse(h.store.values.get(SPOT_FILLS_COVERAGE_KEY)!)).toMatchObject({ through: h.clock.now });
    h.feed.stop();
  });

  it('leaves aside a copy it cannot read', async () => {
    const store = new FakeStore();
    store.values.set(SPOT_FILLS_COVERAGE_KEY, 'not json');
    store.values.set(SPOT_FILLS_LARGE_KEY, '{"rows":1}');
    store.hashes.set(SPOT_FILLS_LATEST_KEY, new Map([['@107', '[{"tid":"x"}]']]));
    const h = feedHarness({ store });
    await h.listen();
    expect(h.feed.latestTrades('@107')).toEqual([]);
    expect(h.feed.largeTrades(0)).toEqual([]);
    expect(h.feed.seen()).toEqual({ since: NOW, deafSince: null, holes: [] });
    h.feed.stop();
  });

  it('holds no more large trades than its cap', async () => {
    const h = feedHarness();
    await h.listen();
    h.client.fills(Array.from({ length: SPOT_LARGE_TRADES_ROW_CAP + 5 }, (_, i) => spotFill('@107', { sz: LARGE, time: NOW - 100_000 + i })));
    expect(h.feed.largeTrades(0)).toHaveLength(SPOT_LARGE_TRADES_ROW_CAP);
    expect(h.feed.largeTrades(0).at(-1)!.time).toBe(NOW - 100_000 + 5);
    // The newest trade the cap dropped, or the oldest still held in a full ring: what is older may be missing.
    expect(h.feed.largeCutMs()).toBe(NOW - 100_000 + 5);
    h.feed.stop();
  });

  it('says no large trade is missing while the ring is not full, and changes its stamp with them', async () => {
    const h = feedHarness();
    await h.listen();
    const before = h.feed.stamp();
    h.client.fills([spotFill('@107', { sz: LARGE })]);
    expect(h.feed.largeCutMs()).toBe(0);
    expect(h.feed.stamp()).not.toBe(before);
    h.feed.stop();
  });
});
