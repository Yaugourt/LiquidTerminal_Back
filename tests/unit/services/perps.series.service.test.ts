/**
 * The two loops that keep the Overview's hourly lines: what a pass reads and in
 * what order, the spread of the hourly burst, the fallback from the data
 * indexer to Hyperliquid, the 3 hour drop, gaps, and the weight meter.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import {
  PerpsSeriesService,
  SERIES_MAX_CONSECUTIVE_FAILURES,
  SERIES_MAX_SPACING_MS,
  SERIES_NEW_SPACING_MS,
  SeriesDeferred,
  SeriesLoop,
  seriesReaders,
  spacingFor,
  type LineRead,
  type SeriesLoopConfig,
  type SeriesLoopDeps,
} from '../../../src/services/perps/perps.series.service';
import { resetInfoProxyOutages } from '../../../src/clients/hypedexer/rest/info/info.client';
import { HyperliquidSeriesClient } from '../../../src/clients/hyperliquid/perp/perp.series.client';
import { hyperliquidWeightMeter } from '../../../src/utils/hyperliquid-weight-meter';
import { buildPerpsRows } from '../../../src/services/perps/perps.rows';
import { wantedMarkets, SERIES_HOURS } from '../../../src/services/perps/perps.series';
import { PERPS_SERIES_KEEP_MS, PERPS_SERIES_PRICE_KEY, PERPS_SERIES_PRICE_LOCK, PERPS_SERIES_REDIS_TTL_S } from '../../../src/constants/perps.cache';
import type { PriceSeries, StoredGroup } from '../../../src/contracts/perps/series';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';

const H = 3_600_000;
const START = Date.UTC(2026, 11, 6, 9, 5, 0);
const perps = buildPerpsRows({ native: FULL_NATIVE, hip3: FULL_HIP3 });
const WANTED = wantedMarkets(perps).price;

const priceLine = (readAt: number): PriceSeries => ({ t0: readAt - 168 * H, readAt, open: 1, c: Array.from({ length: 168 }, () => 1) });

/** Everything a loop leans on, faked: a clock that only moves when a loop sleeps, a store, a lock that runs. */
function harness(options: { wanted?: () => string[]; read?: (coin: string, now: number, isNew: boolean) => Promise<LineRead<PriceSeries>> } = {}) {
  const clock = { now: START };
  const store = new Map<string, string>();
  const sleeps: number[] = [];
  const reads: string[] = [];
  const sets: Array<{ key: string; ttl: number }> = [];
  let wanted = options.wanted ?? ((): string[] => WANTED);
  const locks: string[] = [];
  const snapshot = (): PerpsSnapshot => ({ perps: { ...perps } }) as unknown as PerpsSnapshot;
  const deps: SeriesLoopDeps = {
    snapshots: { get: async () => snapshot() },
    store: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value, ttl) => {
        store.set(key, value);
        sets.push({ key, ttl });
      },
    },
    lock: async (key, _ttl, run, opts) => {
      locks.push(`${key}:${opts.renew}`);
      await run();
      return true;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.now += ms;
    },
    now: () => clock.now,
  };
  const read =
    options.read ??
    (async (coin: string, now: number, _isNew: boolean): Promise<LineRead<PriceSeries>> => {
      reads.push(coin);
      return { line: priceLine(now), source: 'hypedexer' };
    });
  const config: SeriesLoopConfig<PriceSeries> = {
    name: 'price',
    redisKey: PERPS_SERIES_PRICE_KEY,
    lockKey: PERPS_SERIES_PRICE_LOCK,
    // The harness replaces `wanted` by a list; the loop's own takes the snapshot's rows.
    wanted: () => wanted(),
    read: async (coin, now, isNew) => {
      if (options.read) reads.push(coin);
      return read(coin, now, isNew);
    },
  };
  const loop = new SeriesLoop<PriceSeries>(config, deps);
  const saved = (): StoredGroup<PriceSeries> => JSON.parse(store.get(PERPS_SERIES_PRICE_KEY) as string);
  return { loop, clock, store, sleeps, reads, sets, locks, saved, setWanted: (next: () => string[]) => (wanted = next) };
}

describe('SeriesLoop', () => {
  it('reads every followed market once on a cold start, a second apart, and keeps the lines in Redis', async () => {
    const h = harness();
    await h.loop.tick();
    expect(h.reads).toEqual([...WANTED].sort((a, b) => a.localeCompare(b)));
    expect(h.sleeps).toHaveLength(WANTED.length - 1);
    expect(h.sleeps.every((ms) => ms === SERIES_NEW_SPACING_MS)).toBe(true);
    expect(Object.keys(h.saved().series).sort()).toEqual([...WANTED].sort());
    expect(h.sets).toEqual([{ key: PERPS_SERIES_PRICE_KEY, ttl: PERPS_SERIES_REDIS_TTL_S }]);
    expect(h.locks).toEqual([`${PERPS_SERIES_PRICE_LOCK}:true`]);
  });

  it('reads nothing while every line is newer than the latest hh:01', async () => {
    const h = harness();
    await h.loop.tick();
    h.reads.length = 0;
    const locksBefore = h.locks.length;
    h.clock.now += 5 * 60_000;
    await h.loop.tick();
    expect(h.reads).toEqual([]);
    // Nothing due: no lock taken, no read of the copy in Redis.
    expect(h.locks).toHaveLength(locksBefore);
  });

  it('refreshes the stamps of the followed markets in Redis every 10 minutes at least', async () => {
    const h = harness();
    await h.loop.tick();
    const first = h.saved().at;
    h.clock.now += 11 * 60_000;
    await h.loop.tick();
    expect(h.saved().at).toBeGreaterThan(first);
    expect(h.reads).toHaveLength(WANTED.length);
  });

  it('spreads the hourly burst over 3 to 5 minutes, one read at a time', async () => {
    const h = harness();
    await h.loop.tick();
    // The next hour closes: every line is due again.
    h.clock.now = Date.UTC(2026, 11, 6, 10, 1, 30);
    h.reads.length = 0;
    h.sleeps.length = 0;
    await h.loop.tick();
    expect(h.reads).toHaveLength(WANTED.length);
    expect(new Set(h.reads).size).toBe(WANTED.length);
    const total = h.sleeps.reduce((sum, ms) => sum + ms, 0);
    expect(h.sleeps.every((ms) => ms <= SERIES_MAX_SPACING_MS)).toBe(true);
    expect(total).toBeGreaterThanOrEqual(3 * 60_000);
    expect(h.sleeps.every((ms) => ms === h.sleeps[0])).toBe(true);
    expect(total).toBeLessThanOrEqual(5 * 60_000);
  });

  it('reads the least recently read line first in the burst', async () => {
    const h = harness();
    await h.loop.tick();
    h.clock.now = Date.UTC(2026, 11, 6, 10, 1, 30);
    // One line older than the others.
    const stored = h.saved();
    const oldest = WANTED[3];
    stored.series[oldest].readAt = START - 30 * 60_000;
    h.store.set(PERPS_SERIES_PRICE_KEY, JSON.stringify({ ...stored, at: h.clock.now }));
    h.reads.length = 0;
    await h.loop.tick();
    expect(h.reads[0]).toBe(oldest);
  });

  it('reads a market that enters the lists at the next tick, alone, without waiting for the hour', async () => {
    const base = WANTED.slice(0, 6);
    const h = harness({ wanted: () => base });
    await h.loop.tick();
    h.reads.length = 0;
    h.clock.now += 60_000;
    h.setWanted(() => [...base, 'NEWCOIN']);
    await h.loop.tick();
    expect(h.reads).toEqual(['NEWCOIN']);
    expect(Object.keys(h.saved().series)).toContain('NEWCOIN');
  });

  it('reads a market that enters the lists during a pass in that same pass', async () => {
    const base = WANTED.slice(0, 4);
    let reading = 0;
    const h = harness({ wanted: () => base });
    h.setWanted(() => (reading >= 2 ? [...base, 'LATE'] : base));
    const loop = new SeriesLoop<PriceSeries>(
      {
        name: 'price',
        redisKey: PERPS_SERIES_PRICE_KEY,
        lockKey: PERPS_SERIES_PRICE_LOCK,
        wanted: () => (reading >= 2 ? [...base, 'LATE'] : base),
        read: async (coin, now) => {
          reading++;
          h.reads.push(coin);
          return { line: priceLine(now), source: 'hypedexer' };
        },
      },
      {
        snapshots: { get: async () => ({ perps }) as unknown as PerpsSnapshot },
        store: { get: async (key) => h.store.get(key) ?? null, set: async (key, value) => void h.store.set(key, value) },
        lock: async (_key, _ttl, run) => (await run(), true),
        sleep: async (ms) => void (h.clock.now += ms),
        now: () => h.clock.now,
      }
    );
    await loop.tick();
    expect(h.reads).toContain('LATE');
    expect(h.reads).toHaveLength(5);
  });

  it('drops a market 3 hours after it left the lists, with its line', async () => {
    const keep = WANTED.slice(0, 5);
    const gone = WANTED[7];
    const h = harness({ wanted: () => [...keep, gone] });
    await h.loop.tick();
    expect(h.saved().series[gone]).toBeDefined();

    h.setWanted(() => keep);
    h.clock.now += PERPS_SERIES_KEEP_MS - 5 * 60_000;
    await h.loop.tick();
    expect(h.saved().series[gone]).toBeDefined();

    h.clock.now += 10 * 60_000;
    await h.loop.tick();
    const after = h.saved();
    expect(after.series[gone]).toBeUndefined();
    expect(after.wanted[gone]).toBeUndefined();
    expect(Object.keys(after.series).sort()).toEqual([...keep].sort());
  });

  it('keeps the last line of a market whose read fails, and does not ask it again for 10 minutes', async () => {
    const coins = WANTED.slice(0, 3);
    let fail = false;
    const h = harness({
      wanted: () => coins,
      read: async (coin, now) => {
        if (fail && coin === coins[1]) throw new Error('boom');
        return { line: priceLine(now), source: 'hypedexer' };
      },
    });
    await h.loop.tick();
    const before = h.saved().series[coins[1]];
    fail = true;
    h.clock.now = Date.UTC(2026, 11, 6, 10, 1, 30);
    await h.loop.tick();
    expect(h.saved().series[coins[1]]).toEqual(before);
    expect(h.saved().series[coins[0]].readAt).toBeGreaterThan(before.readAt);
  });

  it(`ends the pass after ${SERIES_MAX_CONSECUTIVE_FAILURES} failures in a row`, async () => {
    let calls = 0;
    const h = harness({
      read: async () => {
        calls++;
        throw new Error('down');
      },
    });
    await h.loop.tick();
    expect(calls).toBe(SERIES_MAX_CONSECUTIVE_FAILURES);
  });

  it('does not read when the Overview has no market to follow, and never throws', async () => {
    const h = harness({ wanted: () => [] });
    await expect(h.loop.tick()).resolves.toBeUndefined();
    expect(h.reads).toEqual([]);
    expect(h.locks).toEqual([]);
  });

  it('a market with nothing upstream is not asked again before the next hour', async () => {
    const coins = WANTED.slice(0, 2);
    let calls = 0;
    const h = harness({
      wanted: () => coins,
      read: async (coin, now) => {
        if (coin === coins[1]) {
          calls++;
          return null;
        }
        return { line: priceLine(now), source: 'hypedexer' };
      },
    });
    await h.loop.tick();
    await h.loop.tick();
    h.clock.now += 120_000;
    await h.loop.tick();
    expect(calls).toBe(1);
    expect(h.saved().series[coins[1]]).toBeUndefined();
  });

  it('takes a newer copy from Redis (another instance wrote it) instead of reading again', async () => {
    const h = harness();
    await h.loop.tick();
    const other = harness();
    other.store.set(PERPS_SERIES_PRICE_KEY, h.store.get(PERPS_SERIES_PRICE_KEY) as string);
    other.clock.now = h.clock.now + 60_000;
    await other.loop.tick();
    expect(other.reads).toEqual([]);
  });
});

describe('spacingFor', () => {
  it('shares 4 minutes out, between 1 s and 30 s apart', () => {
    expect(spacingFor(34)).toBe(7_058);
    expect(spacingFor(100)).toBe(2_400);
    expect(spacingFor(1000)).toBe(SERIES_NEW_SPACING_MS);
    expect(spacingFor(1)).toBe(SERIES_MAX_SPACING_MS);
    expect(spacingFor(0)).toBe(SERIES_MAX_SPACING_MS);
  });
});

describe('seriesReaders', () => {
  const NOW = Date.UTC(2026, 11, 6, 9, 41, 0);
  const HOUR = Date.UTC(2026, 11, 6, 9);
  const candles = Array.from({ length: SERIES_HOURS }, (_, i) => ({ t: HOUR - (SERIES_HOURS - i) * H, o: '1', c: '2' }));
  const full = (c: typeof candles) => c as unknown as import('../../../src/clients/hypedexer/rest/candles/candles.client').Candle[];

  beforeEach(() => resetInfoProxyOutages());

  it('takes prices from the data indexer first, and spends no Hyperliquid weight', async () => {
    const provider = { candleSnapshot: jest.fn(async () => full(candles)) };
    const hl = { candleSnapshot: jest.fn(), fundingHistory: jest.fn() };
    const read = await seriesReaders(provider, hl).price('BTC', NOW);
    expect(read?.source).toBe('hypedexer');
    expect(provider.candleSnapshot).toHaveBeenCalledWith('BTC', '1h', HOUR - 168 * H, HOUR - 1);
    expect(hl.candleSnapshot).not.toHaveBeenCalled();
  });

  it('falls back to Hyperliquid when the indexer has no candle for the market', async () => {
    const provider = { candleSnapshot: jest.fn(async () => []) };
    const hl = { candleSnapshot: jest.fn(async () => full(candles)), fundingHistory: jest.fn() };
    const read = await seriesReaders(provider, hl).price('xyz:NEW', NOW);
    expect(read?.source).toBe('hyperliquid');
    expect(hl.candleSnapshot).toHaveBeenCalledWith('xyz:NEW', HOUR - 168 * H, HOUR - 1);
  });

  it('falls back to Hyperliquid when the indexer fails', async () => {
    const provider = { candleSnapshot: jest.fn(async () => { throw new Error('402'); }) };
    const hl = { candleSnapshot: jest.fn(async () => full(candles)), fundingHistory: jest.fn() };
    expect((await seriesReaders(provider, hl).price('BTC', NOW))?.source).toBe('hyperliquid');
  });

  it('is null when neither has a candle', async () => {
    const provider = { candleSnapshot: jest.fn(async () => []) };
    const hl = { candleSnapshot: jest.fn(async () => []), fundingHistory: jest.fn() };
    expect(await seriesReaders(provider, hl).price('X', NOW)).toBeNull();
  });

  it('throws when both fail, so the loop counts a failure', async () => {
    const provider = { candleSnapshot: jest.fn(async () => { throw new Error('402'); }) };
    const hl = { candleSnapshot: jest.fn(async () => { throw new Error('429'); }), fundingHistory: jest.fn() };
    await expect(seriesReaders(provider, hl).price('BTC', NOW)).rejects.toThrow('429');
  });

  it('reads funding from Hyperliquid only, since the 7 days of the hour just started', async () => {
    const provider = { candleSnapshot: jest.fn() };
    const hl = {
      candleSnapshot: jest.fn(),
      fundingHistory: jest.fn(async () => [{ time: HOUR + 12, fundingRate: '0.0000125' }, { time: HOUR - H + 40, fundingRate: '0.00001' }]),
    };
    const read = await seriesReaders(provider, hl).funding('xyz:SP500', NOW);
    expect(hl.fundingHistory).toHaveBeenCalledWith('xyz:SP500', HOUR - 168 * H);
    expect(provider.candleSnapshot).not.toHaveBeenCalled();
    expect(read?.line.f).toEqual([0.00001, 0.0000125]);
  });
});

describe('Hyperliquid weight gate', () => {
  const NOW = Date.UTC(2026, 11, 6, 9, 41, 0);
  const noProvider = { candleSnapshot: jest.fn(async () => []) };

  it('defers a Hyperliquid read, and sends nothing, while the minute has no room', async () => {
    const hl = { candleSnapshot: jest.fn(), fundingHistory: jest.fn() };
    const readers = seriesReaders(noProvider, hl, () => false);
    await expect(readers.funding('BTC', NOW)).rejects.toBeInstanceOf(SeriesDeferred);
    await expect(readers.price('BTC', NOW)).rejects.toBeInstanceOf(SeriesDeferred);
    expect(hl.candleSnapshot).not.toHaveBeenCalled();
    expect(hl.fundingHistory).not.toHaveBeenCalled();
  });

  it('asks a place of the catch-up reads for a market with no line, and for no other', async () => {
    const hl = { candleSnapshot: jest.fn(), fundingHistory: jest.fn(async () => []) };
    const catchUp = jest.fn(() => false);
    const readers = seriesReaders(noProvider, hl, () => true, catchUp);
    await expect(readers.funding('NEW', NOW, true)).rejects.toBeInstanceOf(SeriesDeferred);
    expect(hl.fundingHistory).not.toHaveBeenCalled();
    await readers.funding('BTC', NOW, false);
    expect([catchUp.mock.calls.length, hl.fundingHistory.mock.calls.length]).toEqual([1, 1]);
    // The gate does not decide for it: the place gives reads in the light minute after one over the stop.
    await seriesReaders(noProvider, hl, () => false, () => true).funding('NEW', NOW, true);
    expect(hl.fundingHistory).toHaveBeenCalledTimes(2);
  });

  it('a new market that finds no place does not hold back the lines that are due', async () => {
    const h = harness({
      wanted: () => WANTED.slice(0, 4),
      read: async (coin, now, isNew) => {
        if (isNew && coin === WANTED[0]) throw new SeriesDeferred();
        return { line: priceLine(now), source: 'hyperliquid' };
      },
    });
    await h.loop.tick();
    expect(Object.keys(h.saved().series).sort()).toEqual(WANTED.slice(1, 4).sort());
  });

  it('does not gate the data indexer, which spends no Hyperliquid weight', async () => {
    const hour = Math.floor(NOW / H) * H;
    const provider = { candleSnapshot: jest.fn(async () => [{ t: hour - H, o: '1', c: '2' }] as never) };
    const readers = seriesReaders(provider, { candleSnapshot: jest.fn(), fundingHistory: jest.fn() }, () => false);
    expect((await readers.price('BTC', NOW))?.source).toBe('hypedexer');
  });

  it('a deferred read of a due line ends the pass without counting a failure or silencing the market', async () => {
    let calls = 0;
    let refused = 0;
    const h = harness({
      wanted: () => WANTED.slice(0, 4),
      read: async (_coin, now) => {
        if (++calls === refused) throw new SeriesDeferred();
        return { line: priceLine(now), source: 'hyperliquid' };
      },
    });
    await h.loop.tick();
    // The next hour: the second line due finds no room.
    h.clock.now = START + H;
    calls = 0;
    refused = 2;
    await h.loop.tick();
    expect(calls).toBe(2);
    h.clock.now += 60_000;
    calls = 0;
    refused = 0;
    await h.loop.tick();
    // The next tick reads the three lines the pass left.
    expect(calls).toBe(3);
  });
});

describe('Hyperliquid weight of the series reads', () => {
  const realFetch = global.fetch;
  const answer = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  beforeEach(() => hyperliquidWeightMeter.reset());
  afterEach(() => hyperliquidWeightMeter.reset());
  afterAll(() => {
    global.fetch = realFetch;
  });

  it('counts candleSnapshot at 20 + 1 per 60 candles and fundingHistory at 20 + 1 per 20 rows', async () => {
    const client = new HyperliquidSeriesClient();
    global.fetch = jest.fn(async () => answer(Array.from({ length: 168 }, () => ({ t: 1, o: '1', c: '1' })))) as unknown as typeof fetch;
    await client.candleSnapshot('BTC', 0, 1);
    global.fetch = jest.fn(async () => answer(Array.from({ length: 169 }, () => ({ time: 1, fundingRate: '0', premium: '0', coin: 'BTC' })))) as unknown as typeof fetch;
    await client.fundingHistory('BTC', 0);
    // candles: 20 + floor(168/60) = 22; funding: 20 + floor(169/20) = 28
    expect(hyperliquidWeightMeter.runningWeight()).toBe(22 + 28);
  });
});

describe('PerpsSeriesService', () => {
  const OLD_ENV = process.env.PERPS_SERIES_ENABLED;
  afterEach(() => {
    if (OLD_ENV === undefined) delete process.env.PERPS_SERIES_ENABLED;
    else process.env.PERPS_SERIES_ENABLED = OLD_ENV;
  });

  it('starts nothing when switched off, and stopPolling is always safe', () => {
    process.env.PERPS_SERIES_ENABLED = 'false';
    const readers = { price: jest.fn(), funding: jest.fn() };
    const service = new PerpsSeriesService(readers, {
      snapshots: { get: jest.fn(async () => null) },
      store: { get: jest.fn(async () => null), set: jest.fn() },
      lock: jest.fn(async () => true),
      sleep: jest.fn(),
      now: Date.now,
    });
    service.startPolling();
    service.stopPolling();
    expect(readers.price).not.toHaveBeenCalled();
  });
});
