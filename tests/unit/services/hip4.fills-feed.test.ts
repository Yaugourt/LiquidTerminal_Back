/**
 * The HIP-4 fills feed with a faked socket, store, provider and digest: its switches, what a frame does, the copies and
 * their restore, the bounded gap-fill and seed, and a failure that stays inside it.
 */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  HIP4_FEES_DAY_TTL_S,
  HIP4_FILLS_GAP_FILL_MIN_INTERVAL_MS,
  HIP4_FILLS_RING_KEY,
  HIP4_LAST_TRADES_KEY,
  HIP4_SEED_MIN_CONTRACTS,
  HIP4_SEED_RETRY_MS,
  HIP4_SIZES_KEY,
} from '../../../src/constants/hip4';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { feedHarness, FakeStore, liveFill, settle } from '../../fixtures/hip4/fills-feed';
import { RECORDED_AT, recordedDigest } from '../../fixtures/hip4/recorded';

const FEES_KEY = 'hip4:fees:day:2026-12-07';
const busy = [...recordedDigest().outcomeInfo].filter(([, info]) => (info.contracts24h ?? 0) >= HIP4_SEED_MIN_CONTRACTS);

afterEach(() => {
  delete process.env.HIP4_ENABLED;
  delete process.env.HIP4_FILLS_FEED_ENABLED;
  delete process.env.HIP4_LAST_TRADE_SEED_ENABLED;
});

describe('the switches', () => {
  it.each(['HIP4_ENABLED', 'HIP4_FILLS_FEED_ENABLED'])('%s=false starts nothing: no socket, no read, no call', async (name) => {
    process.env[name] = 'false';
    const { feed, client, store, fetchFills, digest, run } = feedHarness();
    feed.start();
    await run(60_000);
    expect(feed.isOn()).toBe(false);
    expect(client.start).not.toHaveBeenCalled();
    expect(client.fillCbs.size).toBe(0);
    expect(store.get).not.toHaveBeenCalled();
    expect(fetchFills).not.toHaveBeenCalled();
    expect(digest).not.toHaveBeenCalled();
  });

  it('holds the shared client once, however often it is started, and releases it once', async () => {
    const { feed, client } = feedHarness();
    feed.start();
    feed.start();
    feed.stop();
    feed.stop();
    await settle();
    expect(client.start).toHaveBeenCalledTimes(1);
    expect(client.stop).toHaveBeenCalledTimes(1);
    expect(client.fillCbs.size + client.connCbs.size).toBe(0);
  });
});

describe('a frame', () => {
  it('takes the fills of outcomes and nothing else, and attributes them by the market list', async () => {
    const { feed, client, run } = feedHarness();
    feed.start();
    client.setConnected(true, RECORDED_AT);
    await run();
    const [id] = busy[0];
    client.fills([liveFill('BTC'), liveFill('@107'), liveFill(`#${id * 10}`), liveFill('#99999990')]);
    const { lines } = feed.list.linesOf(null, null);
    expect(lines.map((line) => line.coin)).toEqual([`#${id * 10}`, '#99999990']);
    expect(feed.lastTrade(`#${id * 10}`)).toMatchObject({ px: 0.4 });
    expect(feed.list.attributionOf(id)?.deployer).toBeDefined();
    expect(feed.list.attributionOf(9999999)).toBeNull();
    await run(30_000);
    expect(feed.feeDay('2026-12-07')).toMatchObject({ unattributed: 1 });
  });

  it('keeps a failure to itself: the client is never thrown at, and it is logged once', async () => {
    const { feed, client } = feedHarness();
    feed.start();
    await settle();
    expect(() => client.fills([{ coin: null } as never])).not.toThrow();
    client.fills([{ coin: null } as never]);
    const failures = (logDeduplicator.error as jest.Mock).mock.calls.filter(([message]) => String(message).includes('fills failed'));
    expect(failures).toHaveLength(1);
    feed.stop();
  });
});

describe('the copies in Redis', () => {
  it('writes what changed every thirty seconds, with the counters kept forty days, and nothing when nothing did', async () => {
    const { feed, client, store, run } = feedHarness();
    feed.start();
    client.setConnected(true, RECORDED_AT);
    await run();
    await run(30_000);
    store.set.mockClear();
    await run(30_000);
    expect(store.set).not.toHaveBeenCalled();

    client.fills([liveFill('#14850')]);
    await run(30_000);
    expect(store.set.mock.calls.map(([key]) => key).sort()).toEqual([FEES_KEY, HIP4_FILLS_RING_KEY, HIP4_SIZES_KEY, HIP4_LAST_TRADES_KEY]);
    expect(store.ttls.get(FEES_KEY)).toBe(HIP4_FEES_DAY_TTL_S);
    feed.stop();
  });

  it('gives a new process the last trades, the list and the counters back, with the time it missed as a hole', async () => {
    const first = feedHarness();
    first.feed.start();
    first.client.setConnected(true, RECORDED_AT);
    await first.run();
    first.client.fills([liveFill('#14850', { time: RECORDED_AT + 1 })]);
    await first.run(30_000);
    first.feed.stop();

    const second = feedHarness({ store: first.store, now: RECORDED_AT + 120_000 });
    second.feed.start();
    second.client.setConnected(true, RECORDED_AT + 121_000);
    await second.run();
    expect(second.feed.lastTrade('#14850')).toMatchObject({ px: 0.4, time: RECORDED_AT + 1 });
    expect(second.feed.list.linesOf(null, null).lines).toHaveLength(1);
    expect(second.feed.list.since).toBe(RECORDED_AT);
    expect(second.feed.list.holes).toEqual([{ from: RECORDED_AT + 1, to: RECORDED_AT + 121_000 }]);
    expect(second.feed.feeDay('2026-12-07')).toMatchObject({ outcomes: [[1485, 1, 4, 0.02]], gaps: [{ from: RECORDED_AT + 1, to: RECORDED_AT + 121_000 }] });
    second.feed.stop();
  });

  it('writes and counts nothing while Redis cannot be read, then merges what it holds once it can', async () => {
    const store = new FakeStore();
    store.values.set(FEES_KEY, JSON.stringify({ date: '2026-12-07', since: RECORDED_AT - 1_000, through: RECORDED_AT - 500, gaps: [], unattributed: 0, outcomes: [[1485, 7, 70, 0.7]] }));
    store.down = true;
    const { feed, client, run } = feedHarness({ store });
    feed.start();
    client.setConnected(true, RECORDED_AT);
    await run();
    client.fills([liveFill('#14850', { time: RECORDED_AT + 1 })]);
    await run(60_000);
    expect(store.set).not.toHaveBeenCalled();
    expect(feed.feeDay('2026-12-07')).toBeNull();

    store.down = false;
    await run(5_000);
    expect(feed.feeDay('2026-12-07')).toMatchObject({ since: RECORDED_AT - 1_000, outcomes: [[1485, 8, 74, expect.closeTo(0.72, 12)]] });
    feed.stop();
  });

  it('ignores a copy this version does not write', async () => {
    const store = new FakeStore();
    store.values.set(HIP4_LAST_TRADES_KEY, '{"rows":"no"}');
    store.values.set(HIP4_FILLS_RING_KEY, 'not json');
    const { feed, run } = feedHarness({ store });
    feed.start();
    await run();
    expect(feed.lastTrade('#14850')).toBeNull();
    expect(logDeduplicator.warn).toHaveBeenCalledWith(expect.stringContaining('ignored'), { key: HIP4_LAST_TRADES_KEY });
    feed.stop();
  });
});

describe('the gap-fill', () => {
  const page = [{ user: '0xccc', coin: '#14850', side: 'B', dir: 'Buy', px: 0.7, sz: 2, time_ms: RECORDED_AT + 5, tid: 9, fee: 0.001, feeToken: 'USDC' }];

  it('reads one page of 200 after a connection, for the list and the last trades, never the counters', async () => {
    process.env.HIP4_LAST_TRADE_SEED_ENABLED = 'false';
    const { feed, client, fetchFills, run } = feedHarness();
    fetchFills.mockResolvedValue({ data: page });
    feed.start();
    client.setConnected(true, RECORDED_AT);
    await run();
    expect(fetchFills.mock.calls).toEqual([[{ limit: 200 }]]);
    expect(feed.list.linesOf(null, null).lines.map((line) => [line.tid, line.origin])).toEqual([[9, 'rest']]);
    expect(feed.lastTrade('#14850')?.px).toBe(0.7);
    await run(30_000);
    expect(feed.feeDay('2026-12-07')).toBeNull();
    feed.stop();
  });

  it('reads at most once in ten minutes, however often the socket drops', async () => {
    process.env.HIP4_LAST_TRADE_SEED_ENABLED = 'false';
    const { feed, client, fetchFills, clock } = feedHarness();
    feed.start();
    for (let i = 0; i < 20; i++) {
      client.setConnected(true, clock.now);
      await settle();
      client.setConnected(false, clock.now);
      clock.now += 20_000;
    }
    expect(fetchFills).toHaveBeenCalledTimes(1);
    clock.now += HIP4_FILLS_GAP_FILL_MIN_INTERVAL_MS;
    client.setConnected(true, clock.now);
    await settle();
    expect(fetchFills).toHaveBeenCalledTimes(2);
    feed.stop();
  });

  it('leaves the list as it was when the read fails', async () => {
    process.env.HIP4_LAST_TRADE_SEED_ENABLED = 'false';
    const { feed, client, fetchFills, run } = feedHarness();
    fetchFills.mockRejectedValue(new Error('502'));
    feed.start();
    client.setConnected(true, RECORDED_AT);
    await run();
    expect(feed.list.linesOf(null, null).lines).toEqual([]);
    expect(logDeduplicator.error).toHaveBeenCalledWith(expect.stringContaining('gap-fill failed'), { error: '502' });
    feed.stop();
  });
});

describe('a gap-fill that failed', () => {
  beforeEach(() => {
    process.env.HIP4_LAST_TRADE_SEED_ENABLED = 'false';
  });

  it('is tried again at the next ticks, three tries in all, until the next reconnection it is due at', async () => {
    const { feed, client, fetchFills, run, clock } = feedHarness();
    fetchFills.mockRejectedValue(new Error('502'));
    feed.start();
    client.setConnected(true, RECORDED_AT);
    await run();
    for (let i = 0; i < 6; i++) await run(5_000);
    expect(fetchFills).toHaveBeenCalledTimes(3);
    clock.now += HIP4_FILLS_GAP_FILL_MIN_INTERVAL_MS;
    client.setConnected(true, clock.now);
    await settle();
    expect(fetchFills).toHaveBeenCalledTimes(4);
    feed.stop();
  });

  it('fills the list when a later try answers, stops there, and waits while the socket is down', async () => {
    const { feed, client, fetchFills, run, clock } = feedHarness();
    fetchFills.mockRejectedValueOnce(new Error('502')).mockResolvedValue([{ user: '0xccc', coin: '#14850', side: 'B', dir: 'Buy', px: 0.7, sz: 2, time_ms: RECORDED_AT + 5, tid: 9 }]);
    feed.start();
    client.setConnected(true, RECORDED_AT);
    await settle();
    client.setConnected(false, clock.now);
    await run(5_000);
    expect(fetchFills).toHaveBeenCalledTimes(1);
    client.setConnected(true, clock.now);
    for (let i = 0; i < 4; i++) await run(5_000);
    expect(fetchFills).toHaveBeenCalledTimes(2);
    expect(feed.list.linesOf(null, null).lines.map((line) => line.tid)).toEqual([9]);
    feed.stop();
  });
});

describe('the seed', () => {
  it('reads one line for each busy outcome with no restored trade, once per process, with the No side standing for its outcome', async () => {
    const store = new FakeStore();
    const [known] = busy[0];
    store.values.set(HIP4_LAST_TRADES_KEY, JSON.stringify({ savedAt: RECORDED_AT, rows: [[`#${known * 10 + 1}`, 0.5, 1, RECORDED_AT - 1, 'B']] }));
    const { feed, fetchFills, run } = feedHarness({ store });
    fetchFills.mockImplementation(async ({ coin }) => (coin ? [{ user: '0xddd', coin, side: 'B', dir: 'Buy', px: 0.2, sz: 1, time_ms: RECORDED_AT - 10, tid: 1 }] : []));
    feed.start();
    await run();
    await run(5_000);
    await run(120_000);
    const asked = fetchFills.mock.calls.map(([params]) => params);
    expect(busy.length).toBeGreaterThan(1);
    expect(asked).toHaveLength(busy.length - 1);
    expect(asked.every((params) => params.limit === 1)).toBe(true);
    expect(asked.map((params) => params.coin)).not.toContain(`#${known * 10}`);
    expect(feed.lastTrade(`#${busy[1][0] * 10}`)?.px).toBe(0.2);
    // A seeded trade is a price, not a line of the list.
    expect(feed.list.linesOf(null, null).lines).toEqual([]);
    feed.stop();
  });

  it('goes on ten minutes after it gave up, for the outcomes not answered yet and no other', async () => {
    const { feed, fetchFills, run } = feedHarness();
    let answers = 0;
    // One answer (without a trade), then the provider is down for a while.
    fetchFills.mockImplementation(async () => {
      if (++answers === 1) return [];
      if (answers <= 4) throw new Error('down');
      return [];
    });
    feed.start();
    await run();
    await run(5_000);
    expect(fetchFills).toHaveBeenCalledTimes(4);
    await run(HIP4_SEED_RETRY_MS - 60_000);
    expect(fetchFills).toHaveBeenCalledTimes(4);
    await run(60_000);
    await run(60_000);
    const asked = fetchFills.mock.calls.map(([params]) => params.coin);
    expect(asked).toHaveLength(4 + busy.length - 1);
    expect(asked.filter((coin) => coin === asked[0])).toHaveLength(1);
    expect(new Set(asked).size).toBe(busy.length);
    await run(2 * HIP4_SEED_RETRY_MS);
    expect(fetchFills).toHaveBeenCalledTimes(4 + busy.length - 1);
    feed.stop();
  });

  it('gives up after three failures in a row, and makes no call when switched off', async () => {
    const failing = feedHarness();
    failing.fetchFills.mockRejectedValue(new Error('down'));
    failing.feed.start();
    await failing.run();
    await failing.run(5_000);
    expect(failing.fetchFills).toHaveBeenCalledTimes(3);
    failing.feed.stop();

    process.env.HIP4_LAST_TRADE_SEED_ENABLED = 'false';
    const off = feedHarness();
    off.feed.start();
    await off.run();
    await off.run(5_000);
    expect(off.fetchFills).not.toHaveBeenCalled();
    off.feed.stop();
  });
});

describe('a digest that cannot be read', () => {
  it('leaves the fills unattributed and reads it again at the next tick', async () => {
    const { feed, client, digest, run } = feedHarness();
    digest.mockRejectedValueOnce(new Error('no redis')).mockResolvedValueOnce({ copy: null, digest: null, contextsAt: null, key: 'none' });
    feed.start();
    client.setConnected(true, RECORDED_AT);
    await run();
    await run(5_000);
    await run(60_000);
    expect(digest.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(feed.list.attributionOf(1485)).not.toBeNull();
    feed.stop();
  });
});

describe('the fill sizes', () => {
  it('count what the stream gave, once, and nothing of the list read after a hole', async () => {
    const { feed, client, fetchFills, run, clock } = feedHarness();
    fetchFills.mockResolvedValue([{ user: '0xccc', coin: '#14850', side: 'B', dir: 'Buy', px: 0.7, sz: 500, time_ms: RECORDED_AT + 5, tid: 9 }]);
    feed.start();
    await run();
    client.setConnected(true, RECORDED_AT - 1_000);
    const one = liveFill('#14850', { sz: 1 });
    client.fills([one, liveFill('#14850', { sz: 12 }), liveFill('BTC', { sz: 3 })]);
    client.fills([one]);
    client.setConnected(false, RECORDED_AT + 1);
    client.setConnected(true, RECORDED_AT + 10);
    clock.now = RECORDED_AT + 20;
    await run();
    expect(fetchFills).toHaveBeenCalled();
    const { sizes } = feed.sizesAt(clock.now)!;
    expect([sizes.fills, sizes.contracts]).toEqual([2, 13]);
    expect(sizes.gaps).toEqual([{ from: RECORDED_AT, to: RECORDED_AT + 10 }]);
  });

  it('are saved with the other copies and taken up again, a copy of the earlier version left as it was', async () => {
    const store = new FakeStore();
    const first = feedHarness({ store });
    first.feed.start();
    await first.run();
    first.client.setConnected(true, RECORDED_AT - 1_000);
    first.client.fills([liveFill('#14850', { sz: 12 })]);
    await first.run(60_000);
    expect(store.values.has(HIP4_SIZES_KEY)).toBe(true);

    const second = feedHarness({ store, now: RECORDED_AT + 120_000 });
    second.feed.start();
    await second.run();
    second.client.setConnected(true, RECORDED_AT + 120_000);
    const { sizes } = second.feed.sizesAt(second.clock.now)!;
    expect([sizes.fills, sizes.gaps]).toEqual([1, [{ from: RECORDED_AT, to: RECORDED_AT + 120_000 }]]);

    // The process before this version wrote no sizes: the others are read as before and the counting starts afresh.
    store.values.delete(HIP4_SIZES_KEY);
    const third = feedHarness({ store, now: RECORDED_AT + 180_000 });
    third.feed.start();
    await third.run();
    third.client.setConnected(true, RECORDED_AT + 180_000);
    expect(third.feed.sizesAt(third.clock.now)).toMatchObject({ beganInside: true, sizes: { fills: 0, gaps: [] } });
    expect(third.feed.lastTrade('#14850')).not.toBeNull();
  });
});
