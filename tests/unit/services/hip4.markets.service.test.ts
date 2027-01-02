/**
 * The HIP-4 market list loop and the reader of its copy: what a pass reads and keeps, how often (one read of
 * `outcomeMeta` per look, the registry once an hour), what the weight gate does, what a failure keeps, what a wrong
 * shape does, that the switches really stop the reads, and what the reader serves when Redis is down. Hyperliquid
 * and Redis are fakes; nothing here calls an upstream.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import {
  HIP4_MARKETS_EVERY_MS,
  HIP4_MARKETS_KEY,
  HIP4_MARKETS_LOCK,
  HIP4_MARKETS_READ_MEMO_MS,
  HIP4_MARKETS_REDIS_TTL_S,
  HIP4_MARKETS_STALE_AFTER_MS,
  HIP4_TEMPLATES_EVERY_MS,
  HIP4_TEMPLATES_RETRY_MS,
  HIP4_TEMPLATES_STALE_AFTER_MS,
} from '../../../src/constants/hip4';
import { hip4MarketsCopySchema, type Hip4MarketsCopy } from '../../../src/contracts/hip4/markets';
import { Hip4MarketsReader } from '../../../src/services/hip4/hip4.markets.reader';
import { Hip4MarketsService, marketsReader, type MarketsReads } from '../../../src/services/hip4/hip4.markets.service';
import { REFERENCE_DEFERRED_RETRY_MS, REFERENCE_FAILED_RETRY_MS, REFERENCE_TICK_MS, type ReferenceLoopDeps } from '../../../src/services/perps/perps.reference.service';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { hyperliquidWeight } from '../../../src/utils/hyperliquid-weight-meter';
import { RECORDED_AT, RECORDED_META, RECORDED_TEMPLATES, recordedCopy } from '../../fixtures/hip4/recorded';

const T0 = RECORDED_AT;

interface Harness {
  service: Hip4MarketsService;
  clock: { now: number };
  store: Map<string, string>;
  sets: Array<{ key: string; ttl: number }>;
  locks: string[];
  meta: jest.Mock<Promise<unknown>, []>;
  templates: jest.Mock<Promise<unknown>, []>;
  room: { open: boolean };
}

/** A loop with fake reads, a fake Redis, a fake lock, a weight gate and a clock the test moves. */
function harness(o: { meta?: () => Promise<unknown>; templates?: () => Promise<unknown>; seed?: Hip4MarketsCopy } = {}): Harness {
  const clock = { now: T0 };
  const store = new Map<string, string>();
  if (o.seed) store.set(HIP4_MARKETS_KEY, JSON.stringify(o.seed));
  const sets: Array<{ key: string; ttl: number }> = [];
  const locks: string[] = [];
  const deps: ReferenceLoopDeps = {
    store: {
      get: jest.fn(async (key) => store.get(key) ?? null),
      set: jest.fn(async (key, value, ttl) => {
        store.set(key, value);
        sets.push({ key, ttl });
      }),
    },
    lock: async (key, _ttl, run, options) => {
      locks.push(`${key}:${options.renew}`);
      await run();
      return true;
    },
    now: () => clock.now,
  };
  const meta = jest.fn(o.meta ?? (async () => RECORDED_META));
  const templates = jest.fn(o.templates ?? (async () => RECORDED_TEMPLATES));
  const reads: MarketsReads = { outcomeMeta: meta, outcomeTemplates: templates };
  const room = { open: true };
  const service = new Hip4MarketsService(marketsReader(reads, () => room.open), deps);
  return { service, clock, store, sets, locks, meta, templates, room };
}

const stored = (h: Harness): Hip4MarketsCopy => hip4MarketsCopySchema.parse(JSON.parse(h.store.get(HIP4_MARKETS_KEY) as string));

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.HIP4_ENABLED;
  delete process.env.HIP4_MARKETS_ENABLED;
});

describe('the weight of the reads', () => {
  it("is Hyperliquid's documented 20 for each of the two types, so 20.33 a minute at the loop's cadences", () => {
    expect(hyperliquidWeight('outcomeMeta')).toBe(20);
    expect(hyperliquidWeight('outcomeTemplates')).toBe(20);
    const perMinute = hyperliquidWeight('outcomeMeta') + hyperliquidWeight('outcomeTemplates') / 60;
    expect(perMinute).toBeCloseTo(20.33, 2);
  });

  it('has a cadence that the 60 s look turns into one read per look: due at 45 s, not at 60 s', () => {
    expect(HIP4_MARKETS_EVERY_MS).toBeLessThan(REFERENCE_TICK_MS);
    expect(HIP4_MARKETS_EVERY_MS).toBe(45_000);
  });
});

describe('the markets loop', () => {
  it('reads outcomeMeta and the registry once on a cold start, under a renewed lock, and keeps one copy in Redis for 15 minutes', async () => {
    const h = harness();
    await h.service.tick();
    expect(h.meta).toHaveBeenCalledTimes(1);
    expect(h.templates).toHaveBeenCalledTimes(1);
    expect(h.locks).toEqual([`${HIP4_MARKETS_LOCK}:true`]);
    expect(h.sets).toEqual([{ key: HIP4_MARKETS_KEY, ttl: HIP4_MARKETS_REDIS_TTL_S }]);
    expect(HIP4_MARKETS_REDIS_TTL_S).toBe(15 * 60);
    const copy = stored(h);
    expect(copy.readAt).toBe(T0);
    expect(copy.source).toBe('hyperliquid');
    expect(copy.outcomes).toHaveLength(328);
    expect(copy.questions).toHaveLength(36);
    expect(copy.templates).toMatchObject({ readAt: T0 });
    expect(copy.templates?.rows).toHaveLength(31);
  });

  it('keeps what each deployer delegated in the same copy, with no read of its own: the copy is the one the routes read', async () => {
    const h = harness();
    await h.service.tick();
    const copy = stored(h);
    expect(copy.deployers.map((entry) => [entry.venue, entry.delegations?.length, new Set(entry.delegations?.flatMap((delegation) => delegation.holders)).size])).toEqual([['skew', 5, 1], ['out', 5, 3], ['fox', 5, 1], ['txyz', 5, 2]]);
    expect(h.meta).toHaveBeenCalledTimes(1);
    expect(h.templates).toHaveBeenCalledTimes(1);
  });

  it('still reads a copy written before the delegations were kept: the deployers carry none, which is not the same as delegating nothing', () => {
    const old = { ...recordedCopy(), deployers: recordedCopy().deployers.map(({ venue, address }) => ({ venue, address })) };
    const parsed = hip4MarketsCopySchema.safeParse(JSON.parse(JSON.stringify(old)));
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.deployers[0].delegations).toBeUndefined();
  });

  it('reads outcomeMeta at every look of the timer, however late a pass began, and the registry only once', async () => {
    const h = harness();
    for (let minute = 0; minute <= 10; minute += 1) {
      await h.service.tick();
      h.clock.now += 60_000 + 7; // a tick a few milliseconds late each time
    }
    expect(h.meta).toHaveBeenCalledTimes(11);
    expect(h.templates).toHaveBeenCalledTimes(1);
  });

  it('does nothing, with no lock and no read, while the copy is younger than the cadence', async () => {
    const h = harness();
    await h.service.tick();
    h.clock.now += HIP4_MARKETS_EVERY_MS - 1;
    await h.service.tick();
    expect(h.meta).toHaveBeenCalledTimes(1);
    expect(h.locks).toHaveLength(1);
    h.clock.now += 1;
    await h.service.tick();
    expect(h.meta).toHaveBeenCalledTimes(2);
  });

  it('takes the copy another instance wrote and reads nothing', async () => {
    const h = harness({ seed: recordedCopy({ at: T0 - 20_000 }) });
    await h.service.tick();
    expect(h.meta).not.toHaveBeenCalled();
    expect(h.templates).not.toHaveBeenCalled();
    expect(h.locks).toEqual([]);
  });

  it('reads the registry again an hour after its own read, and not before', async () => {
    const h = harness();
    await h.service.tick();
    h.clock.now = T0 + HIP4_TEMPLATES_EVERY_MS - 1;
    await h.service.tick();
    expect(h.meta).toHaveBeenCalledTimes(2);
    expect(h.templates).toHaveBeenCalledTimes(1);
    // The list was renewed a moment before the hour was up; the registry is read at the next pass, which is the first one that finds it an hour old.
    h.clock.now += HIP4_MARKETS_EVERY_MS;
    await h.service.tick();
    expect(h.templates).toHaveBeenCalledTimes(2);
    expect(stored(h).templates?.readAt).toBe(h.clock.now);
  });

  it('is exactly two reads of weight 20 in the first minute and one a minute after (the registry hourly)', async () => {
    const h = harness();
    await h.service.tick();
    const firstMinute = h.meta.mock.calls.length + h.templates.mock.calls.length;
    expect(firstMinute * 20).toBe(40);
    for (let minute = 1; minute < 60; minute += 1) {
      h.clock.now += 60_000;
      await h.service.tick();
    }
    // 60 looks: 60 outcomeMeta reads and the registry once.
    expect(h.meta).toHaveBeenCalledTimes(60);
    expect(h.templates).toHaveBeenCalledTimes(1);
  });

  describe('the weight gate', () => {
    it('defers the read while Hyperliquid has no room: no call, no write, tried again at the next look, never forced', async () => {
      const h = harness();
      h.room.open = false;
      await h.service.tick();
      expect(h.meta).not.toHaveBeenCalled();
      expect(h.templates).not.toHaveBeenCalled();
      expect(h.sets).toEqual([]);
      h.clock.now += REFERENCE_DEFERRED_RETRY_MS - 1;
      await h.service.tick();
      expect(h.meta).not.toHaveBeenCalled();
      h.room.open = true;
      h.clock.now += 1;
      await h.service.tick();
      expect(h.meta).toHaveBeenCalledTimes(1);
      expect(h.sets).toHaveLength(1);
    });

    it('leaves the registry for a later pass when the room is gone after outcomeMeta, and keeps the list it read', async () => {
      const h = harness();
      let calls = 0;
      const gate = jest.fn(() => {
        calls += 1;
        // Room for outcomeMeta (the first look at the gate) and none for the registry (the second).
        return calls !== 2;
      });
      const service = new Hip4MarketsService(marketsReader({ outcomeMeta: h.meta, outcomeTemplates: h.templates }, gate), {
        store: { get: async (key) => h.store.get(key) ?? null, set: async (key, value) => void h.store.set(key, value) },
        lock: async (_key, _ttl, run) => (await run(), true),
        now: () => h.clock.now,
      });
      await service.tick();
      expect(h.meta).toHaveBeenCalledTimes(1);
      expect(h.templates).not.toHaveBeenCalled();
      expect(stored(h).templates).toBeNull();
      // The next pass has room: the registry is read then, with the list.
      h.clock.now += 60_000;
      await service.tick();
      expect(h.templates).toHaveBeenCalledTimes(1);
      expect(stored(h).templates).not.toBeNull();
    });
  });

  describe('a failed read', () => {
    it('keeps the last copy, writes nothing, and is tried again after the failure delay (two minutes), warning once', async () => {
      let fail = false;
      const h = harness({
        meta: async () => {
          if (fail) throw new Error('boom');
          return RECORDED_META;
        },
      });
      await h.service.tick();
      const first = h.store.get(HIP4_MARKETS_KEY);
      fail = true;
      h.clock.now += 60_000;
      await h.service.tick();
      expect(h.store.get(HIP4_MARKETS_KEY)).toBe(first);
      expect(h.sets).toHaveLength(1);
      expect(h.meta).toHaveBeenCalledTimes(2);
      h.clock.now += REFERENCE_FAILED_RETRY_MS - 1;
      await h.service.tick();
      expect(h.meta).toHaveBeenCalledTimes(2);
      h.clock.now += 1;
      await h.service.tick();
      expect(h.meta).toHaveBeenCalledTimes(3);
      expect(logDeduplicator.warn).toHaveBeenCalledTimes(1);
    });

    it('refuses an answer that is not a market list and keeps the copy in use', async () => {
      let answer: unknown = RECORDED_META;
      const h = harness({ meta: async () => answer });
      await h.service.tick();
      const first = h.store.get(HIP4_MARKETS_KEY);
      for (const wrong of ['Unknown type', null, { outcomes: [], questions: [], deployers: [] }, { outcomes: [{ outcome: 1, name: 'x' }] }]) {
        answer = wrong;
        h.clock.now += REFERENCE_FAILED_RETRY_MS + HIP4_MARKETS_EVERY_MS;
        await h.service.tick();
        expect(h.store.get(HIP4_MARKETS_KEY)).toBe(first);
      }
      expect(h.sets).toHaveLength(1);
    });

    it('keeps the previous registry when only the registry read fails, and does not ask again for two minutes', async () => {
      let failTemplates = false;
      const h = harness({
        templates: async () => {
          if (failTemplates) throw new Error('registry down');
          return RECORDED_TEMPLATES;
        },
      });
      await h.service.tick();
      failTemplates = true;
      h.clock.now = T0 + HIP4_TEMPLATES_EVERY_MS;
      await h.service.tick();
      expect(h.templates).toHaveBeenCalledTimes(2);
      // The list was renewed, the registry is the old one with its old read time.
      expect(stored(h).readAt).toBe(T0 + HIP4_TEMPLATES_EVERY_MS);
      expect(stored(h).templates).toMatchObject({ readAt: T0 });
      h.clock.now += 60_000;
      await h.service.tick();
      expect(h.templates).toHaveBeenCalledTimes(2);
      h.clock.now += HIP4_TEMPLATES_RETRY_MS;
      await h.service.tick();
      expect(h.templates).toHaveBeenCalledTimes(3);
    });

    it('serves the list with no registry when the very first registry read fails, and tries it again later', async () => {
      let failTemplates = true;
      const h = harness({
        templates: async () => {
          if (failTemplates) throw new Error('registry down');
          return RECORDED_TEMPLATES;
        },
      });
      await h.service.tick();
      expect(stored(h).templates).toBeNull();
      expect(stored(h).outcomes).toHaveLength(328);
      failTemplates = false;
      h.clock.now += HIP4_TEMPLATES_RETRY_MS;
      await h.service.tick();
      expect(stored(h).templates?.rows).toHaveLength(31);
    });
  });

  describe('the switches', () => {
    it('start no loop at all with HIP4_ENABLED=false or HIP4_MARKETS_ENABLED=false: no tick, no read', async () => {
      jest.useFakeTimers();
      try {
        for (const name of ['HIP4_ENABLED', 'HIP4_MARKETS_ENABLED']) {
          process.env[name] = 'false';
          const h = harness();
          h.service.startPolling();
          await jest.advanceTimersByTimeAsync(3 * REFERENCE_TICK_MS);
          expect(h.meta).not.toHaveBeenCalled();
          expect(h.templates).not.toHaveBeenCalled();
          expect(h.locks).toEqual([]);
          delete process.env[name];
        }
      } finally {
        jest.useRealTimers();
      }
    });

    it('starts the loop when on, reads at once and again at the next look, and stops', async () => {
      jest.useFakeTimers({ now: T0 });
      try {
        const h = harness();
        h.service.startPolling();
        await jest.advanceTimersByTimeAsync(0);
        expect(h.meta).toHaveBeenCalledTimes(1);
        h.service.stopPolling();
        await jest.advanceTimersByTimeAsync(5 * REFERENCE_TICK_MS);
        expect(h.meta).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('never overlaps two looks: a second tick during a slow pass reads nothing', async () => {
    let release: () => void = () => undefined;
    const h = harness({ meta: () => new Promise((resolve) => (release = () => resolve(RECORDED_META))) });
    const first = h.service.tick();
    await h.service.tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.meta).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(h.sets).toHaveLength(1);
  });
});

describe('the reader of the copy', () => {
  function reader(o: { raw?: string | null; fail?: boolean } = {}) {
    const clock = { now: T0 };
    let raw: string | null = o.raw === undefined ? JSON.stringify(recordedCopy()) : o.raw;
    let fail = o.fail ?? false;
    const store = jest.fn(async () => {
      if (fail) throw new Error('redis down');
      return raw;
    });
    return {
      reader: new Hip4MarketsReader(store, () => clock.now),
      clock,
      store,
      set: (value: string | null) => void (raw = value),
      breakRedis: () => void (fail = true),
    };
  }

  it('reads the copy once per memo window however many ask', async () => {
    const r = reader();
    const results = await Promise.all([r.reader.get(), r.reader.get(), r.reader.get()]);
    expect(results.every((copy) => copy?.outcomes.length === 328)).toBe(true);
    expect(r.store).toHaveBeenCalledTimes(1);
    r.clock.now += HIP4_MARKETS_READ_MEMO_MS - 1;
    await r.reader.get();
    expect(r.store).toHaveBeenCalledTimes(1);
    r.clock.now += 1;
    await r.reader.get();
    expect(r.store).toHaveBeenCalledTimes(2);
  });

  it('answers null when there is no copy, and ignores one that is not what the loop writes', async () => {
    expect(await reader({ raw: null }).reader.get()).toBeNull();
    expect(await reader({ raw: '{"readAt": 1}' }).reader.get()).toBeNull();
    expect(await reader({ raw: 'not json' }).reader.get()).toBeNull();
  });

  it('serves the view held while Redis is down, until the copy would have left Redis', async () => {
    const r = reader();
    expect(await r.reader.get()).not.toBeNull();
    r.breakRedis();
    r.clock.now += HIP4_MARKETS_READ_MEMO_MS;
    expect(await r.reader.get()).not.toBeNull();
    r.clock.now += HIP4_MARKETS_REDIS_TTL_S * 1000;
    expect(await r.reader.get()).toBeNull();
  });

  it('gives the outcome ids to the routes that used to read outcomeMeta themselves only when the copy is fresh and complete', async () => {
    const fresh = reader();
    expect(await fresh.reader.freshOutcomeIds(T0 + HIP4_MARKETS_STALE_AFTER_MS)).toHaveLength(328);
    expect(await fresh.reader.freshOutcomeIds(T0 + HIP4_MARKETS_STALE_AFTER_MS + 1)).toBeNull();
    const unread = reader({ raw: JSON.stringify({ ...recordedCopy(), unreadRows: 1 }) });
    expect(await unread.reader.freshOutcomeIds(T0)).toBeNull();
    expect(await reader({ raw: null }).reader.freshOutcomeIds(T0)).toBeNull();
  });

  it('gives the registry rows only while the registry is less than three hours old', async () => {
    const r = reader();
    expect(await r.reader.freshTemplateRows(T0 + HIP4_TEMPLATES_STALE_AFTER_MS)).toHaveLength(31);
    expect(await r.reader.freshTemplateRows(T0 + HIP4_TEMPLATES_STALE_AFTER_MS + 1)).toBeNull();
    const none = reader({ raw: JSON.stringify(recordedCopy({ withTemplates: false })) });
    expect(await none.reader.freshTemplateRows(T0)).toBeNull();
  });
});
