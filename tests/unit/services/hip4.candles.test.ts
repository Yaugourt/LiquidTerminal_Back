import { mergeCandles, parseCandles } from '../../../src/services/candles/watched-candles';
import { Hip4Candles, type Hip4CandlesDeps } from '../../../src/services/hip4/hip4.candles';
import { HIP4_CANDLES_KEPT, HIP4_CANDLES_KEY_PREFIX, HIP4_CANDLES_READS_PER_MINUTE, HIP4_CANDLES_WINDOW_READS_PER_MINUTE } from '../../../src/constants/hip4';
import { resetInfoProxyOutages } from '../../../src/clients/hypedexer/rest/info/info.client';
import relayRecorded from '../../fixtures/hip4/candles-relay-2026-12-08.json';
import hlRecorded from '../../fixtures/hip4/candles-hl-2026-12-08.json';

jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const HOUR = 3_600_000;
const MINUTE = 60_000;
/** Just after the last candle of the recorded answers opened. */
const START = Math.max(...relayRecorded.map((candle) => candle.t)) + 10 * MINUTE;

const candle = (t: number, c = '0.5') => ({ t, T: t + HOUR - 1, s: '#10', i: '1h', o: '0.5', h: '0.5', l: '0.5', c, v: '10', n: 1 });
/** An answer with one candle for each hour asked for, as a provider whose coin trades every hour. */
const hourly = async (_coin: string, start: number, end: number) => Array.from({ length: Math.floor((end - start) / HOUR) + 1 }, (_, index) => candle(Math.floor(start / HOUR) * HOUR + index * HOUR));

function harness(o: { store?: Map<string, string> } = {}) {
  const clock = { now: START };
  const store = o.store ?? new Map<string, string>();
  const relay = jest.fn<Promise<unknown>, [string, number, number]>(hourly);
  const direct = jest.fn<Promise<unknown>, [string, number, number]>(hourly);
  const flags = { room: true, enabled: true };
  const deps: Hip4CandlesDeps = {
    relay,
    direct,
    hasRoom: () => flags.room,
    store: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => void store.set(key, value),
    },
    enabled: () => flags.enabled,
    now: () => clock.now,
  };
  const candles = new Hip4Candles(deps);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  /** One tick, and the reads it started. */
  const tick = async () => {
    candles.tick();
    await settle();
  };
  return { candles, clock, store, relay, direct, flags, tick, settle };
}

beforeEach(() => resetInfoProxyOutages());

describe('Hip4Candles', () => {
  it('reads the whole window once, then only its end, merged, two minutes apart at the least', async () => {
    const { candles, clock, relay, tick } = harness();
    await candles.read('#10', true);
    await tick();
    const [, start, end] = relay.mock.calls[0];
    expect([end, start]).toEqual([clock.now, Math.floor((clock.now - 14 * 24 * HOUR) / HOUR) * HOUR]);
    const first = await candles.read('#10', true);
    expect(first.copy!.rows.length).toBe(14 * 24 + 1);

    clock.now += 2 * MINUTE - 1;
    await tick();
    expect(relay).toHaveBeenCalledTimes(1);
    clock.now += 1;
    relay.mockImplementationOnce(async (_coin, from) => [candle(Math.floor(from / HOUR) * HOUR, '0.9')]);
    await tick();
    expect(relay.mock.calls[1][1]).toBe(Math.floor((clock.now - 3 * HOUR) / HOUR) * HOUR);
    const merged = (await candles.read('#10', true)).copy!;
    // The hour read again is replaced, the others stay.
    expect(merged.rows.find((row) => row.t === relay.mock.calls[1][1])!.c).toBe(0.9);
    expect(merged.rows.length).toBe(14 * 24 + 1);
    expect(merged.readAt).toBe(clock.now);
  });

  it('reads back to the last read when nobody watched for longer than the tail, so that no hour is missing', async () => {
    const { candles, clock, relay, tick } = harness();
    await candles.read('#10', true);
    await tick();
    const readAt = clock.now;
    clock.now += 5 * HOUR;
    await candles.read('#10', true);
    await tick();
    expect(relay.mock.calls[1][1]).toBe(Math.floor(readAt / HOUR) * HOUR);
    const { rows } = (await candles.read('#10', true)).copy!;
    expect(rows.every((row, index) => index === 0 || row.t - rows[index - 1].t === HOUR)).toBe(true);
  });

  it('reads a coin only while a page asks for it, and drops it six hours after the last request', async () => {
    const { candles, clock, relay, tick } = harness();
    await candles.read('#10', true);
    await tick();
    clock.now += 5 * MINUTE + 1;
    await tick();
    expect(relay).toHaveBeenCalledTimes(1);
    clock.now += 6 * HOUR;
    // Held no longer, in memory or as a copy old enough to show.
    relay.mockRejectedValue(new Error('down'));
    const later = await candles.read('#10', false);
    expect(later.copy).toBeNull();
    await tick();
    expect(relay).toHaveBeenCalledTimes(1);
  });

  it('reads at most two coins at once, the ones never read first', async () => {
    const { candles, relay, settle } = harness();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    relay.mockImplementation(async () => {
      await gate;
      return [];
    });
    for (const coin of ['#10', '#20', '#30', '#40']) await candles.read(coin, true);
    candles.tick();
    candles.tick();
    await settle();
    expect(relay.mock.calls.map(([coin]) => coin)).toEqual(['#10', '#20']);
    release();
    await settle();
    candles.tick();
    await settle();
    expect(relay.mock.calls.map(([coin]) => coin)).toEqual(['#10', '#20', '#30', '#40']);
  });

  /** As many ticks as `count` reads need, two at once. */
  const ticks = async (tick: () => Promise<void>, count: number) => {
    for (let index = 0; index < count; index += 1) await tick();
  };
  const coins = (count: number) => Array.from({ length: count }, (_, index) => `#${index + 1}0`);

  const WINDOWS = HIP4_CANDLES_WINDOW_READS_PER_MINUTE;

  it('reads at most 24 whole windows in any minute, the coins that came first first, the others at a later tick', async () => {
    const { candles, clock, relay, tick } = harness();
    const all = coins(WINDOWS + 3);
    const waiting = all.slice(WINDOWS);
    for (const coin of all) await candles.read(coin, true);
    // A page asking again for a coin that waits does not send it to the back of the queue.
    await candles.read(waiting[0], true);
    await ticks(tick, WINDOWS);
    expect(WINDOWS).toBe(24);
    expect(relay.mock.calls.map(([coin]) => coin)).toEqual(all.slice(0, WINDOWS));
    expect(await candles.read(waiting[0], true)).toEqual({ copy: null, failed: false });
    clock.now += MINUTE - 1;
    await ticks(tick, 3);
    expect(relay).toHaveBeenCalledTimes(WINDOWS);
    clock.now += 1;
    await ticks(tick, 3);
    expect(relay.mock.calls.slice(WINDOWS).map(([coin]) => coin)).toEqual(waiting);
  });

  it('counts an attempt that gave nothing', async () => {
    const { candles, clock, relay, flags, tick } = harness();
    flags.room = false;
    relay.mockRejectedValue(new Error('down'));
    for (const coin of coins(WINDOWS + 2)) await candles.read(coin, true);
    await ticks(tick, WINDOWS);
    expect(relay).toHaveBeenCalledTimes(WINDOWS);
    clock.now += MINUTE;
    await ticks(tick, 3);
    expect(relay).toHaveBeenCalledTimes(WINDOWS + 2);
  });

  it('reads at most 40 times in any minute, ends included, and lets the ends go when the whole windows are spent', async () => {
    const store = new Map<string, string>();
    const before = harness({ store });
    // 22 coins with a copy, stored by an earlier process.
    const warm = coins(22);
    for (const coin of warm) await before.candles.read(coin, true);
    await ticks(before.tick, WINDOWS);
    expect(store.size).toBe(22);

    const after = harness({ store });
    after.clock.now = before.clock.now + 2 * MINUTE;
    const cold = Array.from({ length: WINDOWS + 2 }, (_, index) => `#9${index}0`);
    // The cold ones asked first: they are first in the queue, and 2 of them wait.
    for (const coin of [...cold, ...warm]) await after.candles.read(coin, true);
    await ticks(after.tick, 60);
    const read = after.relay.mock.calls.map(([coin]) => coin);
    expect(HIP4_CANDLES_READS_PER_MINUTE).toBe(40);
    expect(read).toHaveLength(HIP4_CANDLES_READS_PER_MINUTE);
    expect(read.filter((coin) => cold.includes(coin))).toEqual(cold.slice(0, WINDOWS));
    after.clock.now += MINUTE;
    for (const coin of [...cold, ...warm]) await after.candles.read(coin, true);
    await ticks(after.tick, 60);
    const later = after.relay.mock.calls.slice(HIP4_CANDLES_READS_PER_MINUTE).map(([coin]) => coin);
    expect(later.slice(0, 2)).toEqual(cold.slice(WINDOWS));
    // The 6 ends left over, then nothing else is due before two minutes.
    expect(later).toHaveLength(2 + 6);
  });

  it('keeps 48 coins in memory, and reads only the end of one that comes back', async () => {
    const { candles, clock, relay, store, tick } = harness();
    const all = coins(HIP4_CANDLES_KEPT);
    for (const coin of all) await candles.read(coin, true);
    for (let minute = 0; minute < HIP4_CANDLES_KEPT / WINDOWS; minute += 1) {
      await ticks(tick, WINDOWS);
      for (const coin of all) await candles.read(coin, true);
      clock.now += MINUTE;
    }
    expect(store.size).toBe(HIP4_CANDLES_KEPT);
    // A 49th coin: the least recently asked, `#10`, leaves memory, not Redis.
    await candles.read('#999990', true);
    expect(store.has(`${HIP4_CANDLES_KEY_PREFIX}#10`)).toBe(true);

    clock.now += 2 * MINUTE;
    const back = await candles.read('#10', true);
    expect(back.copy!.rows.length).toBeGreaterThan(14 * 24 - 1);
    relay.mockClear();
    await ticks(tick, 30);
    const [, start] = relay.mock.calls.find(([coin]) => coin === '#10')!;
    expect(start).toBeGreaterThanOrEqual(Math.floor((back.copy!.readAt - 3 * HOUR) / HOUR) * HOUR);
  });

  it('takes over the stored copy after a restart and does not read it again before two minutes', async () => {
    const before = harness();
    await before.candles.read('#10', true);
    await before.tick();
    const after = harness({ store: before.store });
    after.clock.now = before.clock.now + MINUTE;
    const state = await after.candles.read('#10', true);
    expect(state.copy!.rows.length).toBe(14 * 24 + 1);
    await after.tick();
    expect(after.relay).not.toHaveBeenCalled();
    after.clock.now += MINUTE;
    await after.tick();
    // The end only: the window is not read again.
    expect(after.relay.mock.calls[0][1]).toBe(Math.floor((after.clock.now - 3 * HOUR) / HOUR) * HOUR);
  });

  it('ignores a stored value that is not a copy of its own', async () => {
    const { candles } = harness({ store: new Map([[`${HIP4_CANDLES_KEY_PREFIX}#10`, '{"rows":"no"}'], [`${HIP4_CANDLES_KEY_PREFIX}#20`, 'not json']]) });
    expect((await candles.read('#10', true)).copy).toBeNull();
    expect((await candles.read('#20', true)).copy).toBeNull();
  });

  it('asks Hyperliquid only when the relay fails, and only with weight to spare', async () => {
    const { candles, clock, relay, direct, flags, tick } = harness();
    relay.mockRejectedValue(new Error('relay down'));
    flags.room = false;
    await candles.read('#10', true);
    await tick();
    expect(direct).not.toHaveBeenCalled();
    expect(await candles.read('#10', true)).toEqual({ copy: null, failed: false });
    flags.room = true;
    clock.now += 2 * MINUTE;
    await candles.read('#10', true);
    await tick();
    const state = await candles.read('#10', true);
    expect([direct.mock.calls.length, state.failed, state.copy!.sources]).toEqual([1, false, ['hyperliquid']]);
  });

  it('keeps the candles held when a later read fails', async () => {
    const { candles, clock, relay, direct, tick } = harness();
    await candles.read('#10', true);
    await tick();
    const readAt = clock.now;
    relay.mockRejectedValue(new Error('down'));
    direct.mockRejectedValue(new Error('API error: 500'));
    clock.now += 2 * MINUTE;
    await tick();
    const state = await candles.read('#10', true);
    expect([state.failed, state.copy!.readAt, state.copy!.rows.length]).toEqual([true, readAt, 14 * 24 + 1]);
  });

  it('reads nothing for a coin that is not watched, nor when switched off', async () => {
    const { candles, relay, flags, tick } = harness();
    await candles.read('#10', false);
    await tick();
    flags.enabled = false;
    await candles.read('#20', true);
    await tick();
    expect(relay).not.toHaveBeenCalled();
  });

  it('runs its own tick from startPolling to stopPolling', async () => {
    jest.useFakeTimers();
    try {
      const { candles, relay } = harness();
      await candles.read('#10', true);
      candles.startPolling();
      candles.startPolling();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(relay).toHaveBeenCalledTimes(1);
      candles.stopPolling();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the recorded answers of the outcome candles', () => {
  it('reads the recorded answers of both providers', () => {
    for (const recorded of [relayRecorded, hlRecorded]) {
      const rows = parseCandles(recorded);
      expect(rows).toHaveLength(recorded.length);
      expect(rows[0]).toEqual({ t: recorded[0].t, o: Number(recorded[0].o), h: Number(recorded[0].h), l: Number(recorded[0].l), c: Number(recorded[0].c), v: Number(recorded[0].v), n: recorded[0].n });
    }
  });

  it('leaves out a row it cannot read, and refuses an answer it can read nothing of', () => {
    expect(parseCandles([candle(0), { ...candle(HOUR), c: 'x' }, null])).toHaveLength(1);
    expect(parseCandles([])).toEqual([]);
    expect(() => parseCandles(null)).toThrow('payload');
    expect(() => parseCandles([{ t: 'no' }])).toThrow('readable');
  });

  it('puts what was read over what was held, in order, nothing older than the window', () => {
    const row = (t: number, c: number) => ({ t, o: 1, h: 1, l: 1, c, v: 1, n: 1 });
    expect(mergeCandles([row(1, 1), row(2, 1), row(3, 1)], [row(4, 2), row(3, 2)], 2)).toEqual([row(2, 1), row(3, 2), row(4, 2)]);
  });
});
