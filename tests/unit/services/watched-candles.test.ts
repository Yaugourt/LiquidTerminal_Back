import { mergeCandles, parseCandles, WatchedCandles, type WatchedCandlesDeps, type WatchedCandlesSettings } from '../../../src/services/candles/watched-candles';
import { resetInfoProxyOutages } from '../../../src/clients/hypedexer/rest/info/info.client';

jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MINUTE = 60_000;
/** Half past ten on a day. */
const START = 20_000 * DAY + 10.5 * HOUR;

/** Daily candles, so that nothing here holds by chance of an hourly constant. */
const DAILY: WatchedCandlesSettings = {
  label: 'Test',
  read: 'test candleSnapshot',
  keyPrefix: 'test:candles:v1:',
  intervalMs: DAY,
  windowMs: 10 * DAY,
  tailMs: 2 * DAY,
  refreshMs: 10 * MINUTE,
  watchedMs: 15 * MINUTE,
  keepMs: 12 * HOUR,
  kept: 3,
  concurrent: 2,
  capSpanMs: MINUTE,
  readsPerSpan: 3,
  windowReadsPerSpan: 2,
  tickMs: 500,
};

const candle = (t: number, c = '2') => ({ t, o: '1', h: '3', l: '1', c, v: '10', n: 4 });
/** One candle for each day asked for. */
const daily = async (_coin: string, start: number, end: number) => Array.from({ length: Math.floor((end - start) / DAY) + 1 }, (_, index) => candle(Math.floor(start / DAY) * DAY + index * DAY));

function harness(o: { settings?: Partial<WatchedCandlesSettings>; store?: Map<string, string> } = {}) {
  const clock = { now: START };
  const store = o.store ?? new Map<string, string>();
  const ttls: number[] = [];
  const relay = jest.fn<Promise<unknown>, [string, number, number]>(daily);
  const direct = jest.fn<Promise<unknown>, [string, number, number]>(daily);
  const flags = { room: true, enabled: true };
  const deps: WatchedCandlesDeps = {
    relay,
    direct,
    hasRoom: () => flags.room,
    store: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value, ttl) => {
        ttls.push(ttl);
        store.set(key, value);
      },
    },
    enabled: () => flags.enabled,
    now: () => clock.now,
  };
  const candles = new WatchedCandles({ ...DAILY, ...o.settings }, deps);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  /** One tick, and the reads it started. */
  const tick = async () => {
    candles.tick();
    await settle();
  };
  return { candles, clock, store, ttls, relay, direct, flags, tick, settle };
}

beforeEach(() => resetInfoProxyOutages());

describe('WatchedCandles', () => {
  it('floors the window and the tail on its own interval, and stores under its own prefix for its own time', async () => {
    const { candles, clock, store, ttls, relay, tick } = harness();
    await candles.read('@7', true);
    await tick();
    expect(relay.mock.calls[0]).toEqual(['@7', Math.floor((START - 10 * DAY) / DAY) * DAY, START]);
    expect([(await candles.read('@7', true)).copy!.rows.length, [...store.keys()], ttls]).toEqual([11, ['test:candles:v1:@7'], [43_200]]);

    clock.now += 10 * MINUTE - 1;
    await candles.read('@7', true);
    await tick();
    expect(relay).toHaveBeenCalledTimes(1);
    clock.now += 1;
    relay.mockImplementationOnce(async (_coin, from) => [candle(from, '2.5')]);
    await tick();
    const tail = Math.floor((clock.now - 2 * DAY) / DAY) * DAY;
    expect(relay.mock.calls[1][1]).toBe(tail);
    const { rows } = (await candles.read('@7', true)).copy!;
    expect([rows.length, rows.find((row) => row.t === tail)!.c]).toEqual([11, 2.5]);
  });

  it('keeps to the caps it was given: two whole windows and three reads a minute, three coins', async () => {
    const { candles, clock, relay, tick } = harness();
    for (const coin of ['@1', '@2', '@3']) await candles.read(coin, true);
    await tick();
    await tick();
    expect(relay.mock.calls.map(([coin]) => coin)).toEqual(['@1', '@2']);
    clock.now += MINUTE;
    await tick();
    expect(relay.mock.calls.map(([coin]) => coin)).toEqual(['@1', '@2', '@3']);
    // A fourth coin: the least recently asked leaves memory, its copy stays and only its end is read when it is back.
    await candles.read('@4', true);
    await tick();
    await candles.read('@1', true);
    clock.now += 10 * MINUTE;
    await candles.read('@1', true);
    await tick();
    expect(relay.mock.calls.filter(([coin]) => coin === '@1')[1][1]).toBe(Math.floor((clock.now - 2 * DAY) / DAY) * DAY);
  });

  it('holds nothing of another instance: prefixes keep the copies apart', async () => {
    const store = new Map<string, string>();
    const first = harness({ store });
    const second = harness({ store, settings: { keyPrefix: 'other:' } });
    await first.candles.read('@7', true);
    await first.tick();
    expect((await second.candles.read('@7', true)).copy).toBeNull();
    await second.tick();
    expect([...store.keys()]).toEqual(['test:candles:v1:@7', 'other:@7']);
  });

  it('asks Hyperliquid only when the relay fails, and only with weight to spare', async () => {
    const { candles, clock, relay, direct, flags, tick } = harness();
    relay.mockRejectedValue(new Error('down'));
    flags.room = false;
    await candles.read('@7', true);
    await tick();
    expect([direct.mock.calls.length, await candles.read('@7', true)]).toEqual([0, { copy: null, failed: false }]);
    flags.room = true;
    clock.now += 10 * MINUTE;
    await candles.read('@7', true);
    await tick();
    const state = await candles.read('@7', true);
    expect([state.failed, state.copy!.sources]).toEqual([false, ['hyperliquid']]);
  });

  it('reads a coin our own gate refused as soon as the gate opens, without asking the relay again', async () => {
    const { candles, clock, relay, direct, flags, tick } = harness();
    relay.mockRejectedValue(new Error('down'));
    flags.room = false;
    await candles.read('@7', true);
    for (let second = 0; second < 60; second += 1) {
      await tick();
      clock.now += 1_000;
    }
    // The gate shut: one try, not one a tick.
    expect([relay.mock.calls.length, direct.mock.calls.length]).toEqual([1, 0]);
    flags.room = true;
    await tick();
    expect([relay.mock.calls.length, direct.mock.calls.length, (await candles.read('@7', true)).copy!.rows.length]).toEqual([1, 1, 11]);
  });

  it('asks the relay again for a refused coin once the refresh span is over', async () => {
    const { candles, clock, relay, direct, flags, tick } = harness();
    relay.mockRejectedValueOnce(new Error('down'));
    flags.room = false;
    await candles.read('@7', true);
    await tick();
    clock.now += 10 * MINUTE;
    await tick();
    const state = await candles.read('@7', true);
    expect([relay.mock.calls.length, direct.mock.calls.length, state.copy!.sources]).toEqual([2, 0, ['hypedexer']]);
  });

  it('keeps the copy held, with its age, when our own gate refuses, and waits for its next turn', async () => {
    const { candles, clock, relay, direct, flags, tick } = harness();
    await candles.read('@7', true);
    await tick();
    const readAt = clock.now;
    relay.mockRejectedValue(new Error('down'));
    flags.room = false;
    clock.now += 10 * MINUTE;
    await candles.read('@7', true);
    await tick();
    flags.room = true;
    clock.now += MINUTE;
    await tick();
    const state = await candles.read('@7', true);
    expect([state.copy!.readAt, state.copy!.rows.length, direct.mock.calls.length]).toEqual([readAt, 11, 0]);
  });

  it('waits the whole refresh span after a real failure of both', async () => {
    const { candles, clock, relay, direct, tick } = harness();
    relay.mockRejectedValue(new Error('down'));
    direct.mockRejectedValue(new Error('API error: 500'));
    await candles.read('@7', true);
    await tick();
    clock.now += MINUTE;
    await tick();
    expect([relay.mock.calls.length, direct.mock.calls.length, (await candles.read('@7', true)).failed]).toEqual([1, 1, true]);
  });

  it('reads nothing when switched off or not watched, and ticks by itself at its own pace', async () => {
    jest.useFakeTimers();
    try {
      const { candles, relay, flags } = harness();
      flags.enabled = false;
      candles.startPolling();
      expect(jest.getTimerCount()).toBe(0);
      flags.enabled = true;
      await candles.read('@7', false);
      candles.startPolling();
      await jest.advanceTimersByTimeAsync(500);
      expect(relay).not.toHaveBeenCalled();
      await candles.read('@7', true);
      await jest.advanceTimersByTimeAsync(500);
      expect(relay).toHaveBeenCalledTimes(1);
      candles.stopPolling();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('parseCandles and mergeCandles', () => {
  it('leaves out a row it cannot read, refuses an answer it can read nothing of, and merges in order', () => {
    expect(parseCandles([candle(0), { ...candle(DAY), c: 'x' }, null])).toEqual([{ t: 0, o: 1, h: 3, l: 1, c: 2, v: 10, n: 4 }]);
    expect(parseCandles([])).toEqual([]);
    expect(() => parseCandles(null)).toThrow('payload');
    expect(() => parseCandles([{ t: 'no' }])).toThrow('readable');
    const row = (t: number, c: number) => ({ t, o: 1, h: 1, l: 1, c, v: 1, n: 1 });
    expect(mergeCandles([row(1, 1), row(2, 1), row(3, 1)], [row(4, 2), row(3, 2)], 2)).toEqual([row(2, 1), row(3, 2), row(4, 2)]);
  });
});
