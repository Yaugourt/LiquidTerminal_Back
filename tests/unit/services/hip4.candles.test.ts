import { Hip4Candles, mergeHip4Candles, parseHip4Candles, type Hip4CandlesDeps } from '../../../src/services/hip4/hip4.candles';
import { HIP4_CANDLES_KEPT, HIP4_CANDLES_KEY_PREFIX } from '../../../src/constants/hip4';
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
      delete: async (key) => void store.delete(key),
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

  it('keeps 48 coins, the least recently asked leaving with its stored copy', async () => {
    const { candles, relay, store, tick } = harness();
    for (let index = 0; index < HIP4_CANDLES_KEPT; index += 1) await candles.read(`#${index}0`, true);
    for (let index = 0; index < HIP4_CANDLES_KEPT / 2; index += 1) await tick();
    expect([relay.mock.calls.length, store.size]).toEqual([HIP4_CANDLES_KEPT, HIP4_CANDLES_KEPT]);
    await candles.read('#00', true);
    await candles.read('#999990', true);
    expect(store.has(`${HIP4_CANDLES_KEY_PREFIX}#10`)).toBe(false);
    expect(store.has(`${HIP4_CANDLES_KEY_PREFIX}#00`)).toBe(true);
    await tick();
    expect([store.size, relay.mock.calls[HIP4_CANDLES_KEPT][0]]).toEqual([HIP4_CANDLES_KEPT, '#999990']);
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
    expect(await candles.read('#10', true)).toEqual({ copy: null, failed: true });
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

describe('parseHip4Candles and mergeHip4Candles', () => {
  it('reads the recorded answers of both providers', () => {
    for (const recorded of [relayRecorded, hlRecorded]) {
      const rows = parseHip4Candles(recorded);
      expect(rows).toHaveLength(recorded.length);
      expect(rows[0]).toEqual({ t: recorded[0].t, o: Number(recorded[0].o), h: Number(recorded[0].h), l: Number(recorded[0].l), c: Number(recorded[0].c), v: Number(recorded[0].v), n: recorded[0].n });
    }
  });

  it('leaves out a row it cannot read, and refuses an answer it can read nothing of', () => {
    expect(parseHip4Candles([candle(0), { ...candle(HOUR), c: 'x' }, null])).toHaveLength(1);
    expect(parseHip4Candles([])).toEqual([]);
    expect(() => parseHip4Candles(null)).toThrow('payload');
    expect(() => parseHip4Candles([{ t: 'no' }])).toThrow('readable');
  });

  it('puts what was read over what was held, in order, nothing older than the window', () => {
    const row = (t: number, c: number) => ({ t, o: 1, h: 1, l: 1, c, v: 1, n: 1 });
    expect(mergeHip4Candles([row(1, 1), row(2, 1), row(3, 1)], [row(4, 2), row(3, 2)], 2)).toEqual([row(2, 1), row(3, 2), row(4, 2)]);
  });
});
