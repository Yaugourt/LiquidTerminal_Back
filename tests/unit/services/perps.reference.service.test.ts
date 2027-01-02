/**
 * The loops that keep the caps and categories copies: what a pass reads and
 * from where (the data indexer's relay, then Hyperliquid), what a failure
 * keeps, the weight gate, the lock, and what the reader serves from Redis.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import {
  REFERENCE_DEFERRED_RETRY_MS,
  REFERENCE_FAILED_RETRY_MS,
  ReferenceDeferred,
  ReferenceLoop,
  PerpsReferenceService,
  capsReader,
  categoriesReader,
  limitsReader,
  type ReferenceLoopConfig,
  type ReferenceLoopDeps,
} from '../../../src/services/perps/perps.reference.service';
import { PerpsReferenceReader, REFERENCE_READ_MEMO_MS } from '../../../src/services/perps/perps.reference.reader';
import { resetInfoProxyOutages } from '../../../src/clients/hypedexer/rest/info/info.client';
import {
  PERPS_CAPS_EVERY_MS,
  PERPS_CAPS_KEY,
  PERPS_CAPS_LOCK,
  PERPS_CAPS_REDIS_TTL_S,
  PERPS_CATEGORIES_KEY,
  PERPS_CATEGORIES_REDIS_TTL_S,
  PERPS_LIMITS_EVERY_MS,
  PERPS_LIMITS_KEY,
  PERPS_LIMITS_REDIS_TTL_S,
  PERPS_LIMITS_STALE_AFTER_MS,
} from '../../../src/constants/perps.cache';
import { capsCopySchema, limitsCopySchema, type CapsCopy } from '../../../src/contracts/perps/reference';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { limitsCopy, RECORDED_LIMITS, RELAY_LIMITS } from '../../fixtures/perps/dex-limits';
import { CAPS_AT, capsCopy, categoriesCopy, referenceStoreEntries } from '../../fixtures/perps/reference-inputs';

const T0 = Date.UTC(2026, 11, 6, 9, 0, 0);

/** What the indexer and Hyperliquid answer to the loop's reads (shapes measured 2026-12-06). */
const PERP_DEXS = [
  null,
  { name: 'xyz', fullName: 'XYZ', assetToStreamingOiCap: [['xyz:AAPL', '200000000.0']] },
  { name: 'abcd', fullName: 'ABCDEx', assetToStreamingOiCap: [] },
];

function providers(
  overrides: { perpDexs?: jest.Mock; atCap?: jest.Mock; hlPerpDexs?: jest.Mock; hlAtCap?: jest.Mock; categories?: jest.Mock; limits?: jest.Mock; hlLimits?: jest.Mock } = {}
) {
  const provider = {
    perpDexs: overrides.perpDexs ?? jest.fn(async () => PERP_DEXS),
    perpsAtOpenInterestCap: overrides.atCap ?? jest.fn(async (dex?: string) => (dex === 'xyz' ? [] : ['HMSTR', 'SAGA'])),
    perpDexLimits: overrides.limits ?? jest.fn(async (dex: string) => RECORDED_LIMITS[dex]),
  };
  const hyperliquid = {
    perpDexs: overrides.hlPerpDexs ?? jest.fn(async () => PERP_DEXS),
    perpsAtOpenInterestCap: overrides.hlAtCap ?? jest.fn(async () => ['HMSTR']),
    perpDexLimits: overrides.hlLimits ?? jest.fn(async (dex: string) => RECORDED_LIMITS[dex]),
    perpCategories: overrides.categories ?? jest.fn(async () => [['xyz:AAPL', 'stocks'], ['xyz:EUR', 'FX']]),
  };
  return { provider, hyperliquid };
}

beforeEach(() => {
  jest.clearAllMocks();
  resetInfoProxyOutages();
});

describe('capsReader', () => {
  it('reads the DEX once and each list that matters once: 1 + native + the DEX that have caps, all from the indexer', async () => {
    const { provider, hyperliquid } = providers();
    const copy = await capsReader(provider, hyperliquid, () => true)(null, T0);
    expect(provider.perpDexs).toHaveBeenCalledTimes(1);
    // `abcd` has no cap: no list is read for it.
    expect(provider.perpsAtOpenInterestCap.mock.calls.map((c) => c[0])).toEqual([undefined, 'xyz']);
    expect(hyperliquid.perpDexs).not.toHaveBeenCalled();
    expect(copy).toMatchObject({ capsReadAt: T0, sources: ['hypedexer'] });
    expect(copy.dexes.xyz).toEqual({ fullName: 'XYZ', caps: { 'xyz:AAPL': 200_000_000 } });
    expect(copy.atCap).toEqual({ native: { readAt: T0, markets: ['HMSTR', 'SAGA'] }, xyz: { readAt: T0, markets: [] } });
    expect(capsCopySchema.safeParse(JSON.parse(JSON.stringify(copy))).success).toBe(true);
  });

  it('falls back to Hyperliquid, with a source naming it, when the indexer fails, and warns once for the outage', async () => {
    const down = jest.fn(async () => {
      throw new Error('503');
    });
    const { provider, hyperliquid } = providers({ perpDexs: down, atCap: down });
    const read = capsReader(provider, hyperliquid, () => true);
    const first = await read(null, T0);
    expect(first.sources).toEqual(['hyperliquid']);
    expect(hyperliquid.perpsAtOpenInterestCap).toHaveBeenCalledTimes(2);
    await read(first, T0 + PERPS_CAPS_EVERY_MS);
    // One warning per read name (the DEX read and the at-cap lists), not one per call or per pass.
    const warned = (logDeduplicator.warn as jest.Mock).mock.calls.map((c) => c[1].read).sort();
    expect(warned).toEqual(['perpDexs', 'perpsAtOpenInterestCap']);
  });

  it('lists both sources when the pass used both', async () => {
    const { provider, hyperliquid } = providers({
      atCap: jest.fn(async (dex?: string) => {
        if (dex === 'xyz') throw new Error('503');
        return ['HMSTR'];
      }),
    });
    const copy = await capsReader(provider, hyperliquid, () => true)(null, T0);
    expect([...copy.sources].sort()).toEqual(['hyperliquid', 'hypedexer'].sort());
  });

  it('defers the pass without a call to Hyperliquid when the indexer fails and the weight has no room', async () => {
    const down = jest.fn(async () => {
      throw new Error('503');
    });
    const { provider, hyperliquid } = providers({ perpDexs: down });
    await expect(capsReader(provider, hyperliquid, () => false)(null, T0)).rejects.toBeInstanceOf(ReferenceDeferred);
    expect(hyperliquid.perpDexs).not.toHaveBeenCalled();
  });

  it('keeps the previous list of a DEX it could not read, with its own older time, and fails when the DEX read fails', async () => {
    const { provider, hyperliquid } = providers();
    const previous = capsCopy(T0 - PERPS_CAPS_EVERY_MS);
    previous.atCap.xyz = { readAt: T0 - PERPS_CAPS_EVERY_MS, markets: ['xyz:OLD'] };
    const failXyz = providers({
      atCap: jest.fn(async (dex?: string) => {
        if (dex === 'xyz') throw new Error('boom');
        return [];
      }),
      hlAtCap: jest.fn(async () => {
        throw new Error('boom');
      }),
    });
    const copy = await capsReader(failXyz.provider, failXyz.hyperliquid, () => true)(previous, T0);
    expect(copy.atCap.xyz).toEqual({ readAt: T0 - PERPS_CAPS_EVERY_MS, markets: ['xyz:OLD'] });
    expect(copy.atCap.native).toEqual({ readAt: T0, markets: [] });

    const noDexes = jest.fn(async () => {
      throw new Error('boom');
    });
    const dead = providers({ perpDexs: noDexes, hlPerpDexs: noDexes });
    await expect(capsReader(dead.provider, dead.hyperliquid, () => true)(previous, T0)).rejects.toThrow('boom');
    expect(provider.perpDexs).not.toHaveBeenCalled();
    expect(hyperliquid.perpCategories).not.toHaveBeenCalled();
  });

  it('keeps the lists a deferred pass did not reach: the ones after the deferral stay as they were', async () => {
    const down = jest.fn(async () => {
      throw new Error('503');
    });
    // perpDexs through the indexer, then every list falls to Hyperliquid, which has no room.
    const { provider, hyperliquid } = providers({ atCap: down });
    const previous = capsCopy(T0 - PERPS_CAPS_EVERY_MS);
    previous.atCap.xyz = { readAt: T0 - PERPS_CAPS_EVERY_MS, markets: ['xyz:OLD'] };
    const copy = await capsReader(provider, hyperliquid, () => false)(previous, T0);
    expect(hyperliquid.perpsAtOpenInterestCap).not.toHaveBeenCalled();
    expect(copy.atCap.xyz).toEqual({ readAt: T0 - PERPS_CAPS_EVERY_MS, markets: ['xyz:OLD'] });
    expect(copy.atCap.native).toEqual(previous.atCap.native);
  });
});

describe('limitsReader', () => {
  const wanted = (dexes: string[] | null) => async () => dexes;
  const down = () =>
    jest.fn(async () => {
      throw new Error('503');
    });

  it('reads the relay\'s real answers without a call to Hyperliquid, hourly, and keeps the copy in Redis past its stale limit', async () => {
    const { provider, hyperliquid } = providers({ limits: jest.fn(async (dex: string) => RELAY_LIMITS[dex]) });
    const copy = await limitsReader(provider, hyperliquid, () => true, wanted(['xyz', 'io']))(null, T0);
    expect(hyperliquid.perpDexLimits).not.toHaveBeenCalled();
    expect(copy.sources).toEqual(['hypedexer']);
    expect(copy.dexes.xyz.marketsWithCap).toBe(147);
    expect(copy.dexes.io.marketsWithCap).toBe(22);
    expect(PERPS_LIMITS_EVERY_MS).toBe(3_600_000);
    expect(PERPS_LIMITS_STALE_AFTER_MS).toBe(3 * PERPS_LIMITS_EVERY_MS);
    expect(PERPS_LIMITS_REDIS_TTL_S * 1000).toBeGreaterThan(PERPS_LIMITS_STALE_AFTER_MS);
  });

  it('reads each DEX the caps copy lists once, from the indexer, and keeps the figures of the recorded answers', async () => {
    const { provider, hyperliquid } = providers();
    const copy = await limitsReader(provider, hyperliquid, () => true, wanted(['xyz', 'io']))(null, T0);
    expect(provider.perpDexLimits.mock.calls).toEqual([['xyz'], ['io']]);
    expect(hyperliquid.perpDexLimits).not.toHaveBeenCalled();
    expect(copy).toMatchObject({ limitsReadAt: T0, missing: [], sources: ['hypedexer'] });
    expect(copy.dexes.xyz).toMatchObject({ readAt: T0, totalOiCapUsd: 10_000_000_000, maxTransferUsd: 3_000_000_000 });
    expect(copy.dexes.io.totalOiCapUsd).toBe(500_000_000);
    expect(limitsCopySchema.safeParse(JSON.parse(JSON.stringify(copy))).success).toBe(true);
  });

  it('falls back to Hyperliquid, naming it, when the indexer fails or answers another shape, and warns once for the outage', async () => {
    const { provider, hyperliquid } = providers({ limits: down() });
    const read = limitsReader(provider, hyperliquid, () => true, wanted(['xyz', 'io']));
    const first = await read(null, T0);
    expect(first.sources).toEqual(['hyperliquid']);
    expect(hyperliquid.perpDexLimits).toHaveBeenCalledTimes(2);
    await read(first, T0 + PERPS_LIMITS_EVERY_MS);
    expect((logDeduplicator.warn as jest.Mock).mock.calls.filter((c) => c[1].read === 'perpDexLimits')).toHaveLength(1);

    const odd = providers({ limits: jest.fn(async () => ({ something: 'else' })) });
    const copy = await limitsReader(odd.provider, odd.hyperliquid, () => true, wanted(['xyz']))(null, T0);
    expect(copy.sources).toEqual(['hyperliquid']);
    expect(odd.hyperliquid.perpDexLimits).toHaveBeenCalledWith('xyz');
  });

  it('defers without a call to Hyperliquid when the indexer fails and the weight has no room, and when the caps copy is not there yet', async () => {
    const { provider, hyperliquid } = providers({ limits: down() });
    await expect(limitsReader(provider, hyperliquid, () => false, wanted(['xyz']))(null, T0)).rejects.toBeInstanceOf(ReferenceDeferred);
    expect(hyperliquid.perpDexLimits).not.toHaveBeenCalled();
    const fresh = providers();
    await expect(limitsReader(fresh.provider, fresh.hyperliquid, () => true, wanted(null))(null, T0)).rejects.toBeInstanceOf(ReferenceDeferred);
    expect(fresh.provider.perpDexLimits).not.toHaveBeenCalled();
  });

  it('keeps the previous entry of a DEX it could not read with its own older time, lists a DEX never read as missing, and fails when none was read', async () => {
    const previous = limitsCopy(T0 - PERPS_LIMITS_EVERY_MS);
    const failIo = jest.fn(async (dex: string) => {
      if (dex === 'io') throw new Error('boom');
      return RECORDED_LIMITS[dex];
    });
    const both = providers({ limits: failIo, hlLimits: failIo });
    const copy = await limitsReader(both.provider, both.hyperliquid, () => true, wanted(['xyz', 'io', 'flx']))(previous, T0);
    expect(copy.dexes.xyz.readAt).toBe(T0);
    expect(copy.dexes.io.readAt).toBe(T0 - PERPS_LIMITS_EVERY_MS);
    // `flx` is in the earlier copy too (the fixture holds every DEX with caps), so nothing is missing here.
    expect(copy.missing).toEqual([]);
    const cold = await limitsReader(both.provider, both.hyperliquid, () => true, wanted(['xyz', 'io']))(null, T0);
    expect(cold.missing).toEqual(['io']);
    expect(Object.keys(cold.dexes)).toEqual(['xyz']);

    const dead = providers({ limits: down(), hlLimits: down() });
    await expect(limitsReader(dead.provider, dead.hyperliquid, () => true, wanted(['xyz']))(previous, T0)).rejects.toThrow('503');
  });

  it('drops the entry of a DEX that no longer has caps', async () => {
    const { provider, hyperliquid } = providers();
    const copy = await limitsReader(provider, hyperliquid, () => true, wanted(['xyz']))(limitsCopy(T0 - PERPS_LIMITS_EVERY_MS), T0);
    expect(Object.keys(copy.dexes)).toEqual(['xyz']);
  });
});

describe('the limits loop switch', () => {
  const loops = (service: PerpsReferenceService) => service as unknown as { limitsLoop: { start: () => void; stop: () => void } };
  afterEach(() => {
    delete process.env.PERPS_OI_LIMITS_ENABLED;
    delete process.env.PERPS_OI_ENABLED;
  });

  it('is on by default, off with its own switch at the word false or with the page switch at false', () => {
    expect(PerpsReferenceService.limitsEnabled()).toBe(true);
    process.env.PERPS_OI_LIMITS_ENABLED = 'true';
    expect(PerpsReferenceService.limitsEnabled()).toBe(true);
    process.env.PERPS_OI_LIMITS_ENABLED = 'false';
    expect(PerpsReferenceService.limitsEnabled()).toBe(false);
    process.env.PERPS_OI_LIMITS_ENABLED = 'true';
    process.env.PERPS_OI_ENABLED = 'false';
    expect(PerpsReferenceService.limitsEnabled()).toBe(false);
  });

  it('starts the loop by default, and starts nothing (zero call, zero timer) with the switch at false', () => {
    const service = new PerpsReferenceService();
    const start = jest.spyOn(loops(service).limitsLoop, 'start').mockImplementation(() => undefined);
    const stop = jest.spyOn(loops(service).limitsLoop, 'stop').mockImplementation(() => undefined);
    service.startPolling();
    expect(start).toHaveBeenCalledTimes(1);
    service.stopPolling();
    expect(stop).toHaveBeenCalled();
    start.mockClear();
    process.env.PERPS_OI_LIMITS_ENABLED = 'false';
    service.startPolling();
    expect(start).not.toHaveBeenCalled();
    service.stopPolling();
  });
});

describe('categoriesReader', () => {
  it('reads Hyperliquid (the indexer\'s relay does not answer this type) and lower-cases', async () => {
    const { hyperliquid } = providers();
    const copy = await categoriesReader(hyperliquid, () => true)(null, T0);
    expect(copy).toEqual({ readAt: T0, categories: { 'xyz:AAPL': 'stocks', 'xyz:EUR': 'fx' } });
    expect(hyperliquid.perpCategories).toHaveBeenCalledTimes(1);
  });

  it('defers without a call when the weight has no room, and does not take an empty answer for the categories', async () => {
    const { hyperliquid } = providers();
    await expect(categoriesReader(hyperliquid, () => false)(null, T0)).rejects.toBeInstanceOf(ReferenceDeferred);
    expect(hyperliquid.perpCategories).not.toHaveBeenCalled();
    const empty = providers({ categories: jest.fn(async () => []) });
    await expect(categoriesReader(empty.hyperliquid, () => true)(null, T0)).rejects.toThrow('no market');
  });
});

/** A loop over a fake store, lock and clock, with a reader the test controls. */
function loopOf(read: ReferenceLoopConfig<CapsCopy>['read'], seed?: CapsCopy) {
  const clock = { now: T0 };
  const store = new Map<string, string>();
  if (seed) store.set(PERPS_CAPS_KEY, JSON.stringify(seed));
  const sets: Array<{ key: string; ttl: number }> = [];
  const locks: string[] = [];
  const deps: ReferenceLoopDeps = {
    store: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value, ttl) => {
        store.set(key, value);
        sets.push({ key, ttl });
      },
    },
    lock: async (key, _ttl, run, options) => {
      locks.push(`${key}:${options.renew}`);
      await run();
      return true;
    },
    now: () => clock.now,
  };
  const loop = new ReferenceLoop<CapsCopy>(
    {
      name: 'caps',
      redisKey: PERPS_CAPS_KEY,
      lockKey: PERPS_CAPS_LOCK,
      everyMs: PERPS_CAPS_EVERY_MS,
      redisTtlS: PERPS_CAPS_REDIS_TTL_S,
      parse: (raw) => {
        const parsed = capsCopySchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      readAtOf: (copy) => copy.capsReadAt,
      read,
    },
    deps
  );
  return { loop, clock, store, sets, locks };
}

describe('ReferenceLoop', () => {
  it('reads on a cold start under a renewed lock and keeps the copy in Redis with its time to live', async () => {
    const read = jest.fn(async (_p: CapsCopy | null, now: number) => capsCopy(now));
    const h = loopOf(read);
    await h.loop.tick();
    expect(read).toHaveBeenCalledTimes(1);
    expect(h.locks).toEqual([`${PERPS_CAPS_LOCK}:true`]);
    expect(h.sets).toEqual([{ key: PERPS_CAPS_KEY, ttl: PERPS_CAPS_REDIS_TTL_S }]);
  });

  it('does nothing, with no lock, while the copy is younger than its period, and reads again after', async () => {
    const read = jest.fn(async (_p: CapsCopy | null, now: number) => capsCopy(now));
    const h = loopOf(read);
    await h.loop.tick();
    h.clock.now += PERPS_CAPS_EVERY_MS - 1;
    await h.loop.tick();
    expect(read).toHaveBeenCalledTimes(1);
    expect(h.locks).toHaveLength(1);
    h.clock.now += 1;
    await h.loop.tick();
    expect(read).toHaveBeenCalledTimes(2);
    // The second read starts from the first one's copy.
    expect((read.mock.calls[1][0] as CapsCopy).capsReadAt).toBe(T0);
  });

  it('takes a fresh copy another instance wrote, and reads nothing', async () => {
    const read = jest.fn(async (_p: CapsCopy | null, now: number) => capsCopy(now));
    const h = loopOf(read, capsCopy(T0 - 60_000));
    await h.loop.tick();
    expect(read).not.toHaveBeenCalled();
    expect(h.locks).toEqual([]);
  });

  it('keeps the last copy when a pass fails, tries again after two minutes, warns once, and says when it works again', async () => {
    let fail = true;
    const read = jest.fn(async (_p: CapsCopy | null, now: number) => {
      if (fail) throw new Error('both down');
      return capsCopy(now);
    });
    const h = loopOf(read, capsCopy(T0 - PERPS_CAPS_EVERY_MS - 1));
    await h.loop.tick();
    expect(h.sets).toEqual([]);
    expect(JSON.parse(h.store.get(PERPS_CAPS_KEY) as string).capsReadAt).toBe(T0 - PERPS_CAPS_EVERY_MS - 1);
    h.clock.now += 60_000;
    await h.loop.tick();
    expect(read).toHaveBeenCalledTimes(1);
    h.clock.now += REFERENCE_FAILED_RETRY_MS;
    await h.loop.tick();
    expect(read).toHaveBeenCalledTimes(2);
    expect(logDeduplicator.warn).toHaveBeenCalledTimes(1);
    fail = false;
    h.clock.now += REFERENCE_FAILED_RETRY_MS;
    await h.loop.tick();
    expect(h.sets).toHaveLength(1);
    expect(logDeduplicator.info).toHaveBeenCalledWith('Perps reference: read again, the copy is renewed', { read: 'caps' });
  });

  it('waits a minute, without a warning, when the weight has no room', async () => {
    const read = jest.fn(async () => {
      throw new ReferenceDeferred();
    });
    const h = loopOf(read);
    await h.loop.tick();
    await h.loop.tick();
    expect(read).toHaveBeenCalledTimes(1);
    h.clock.now += REFERENCE_DEFERRED_RETRY_MS;
    await h.loop.tick();
    expect(read).toHaveBeenCalledTimes(2);
    expect(logDeduplicator.warn).not.toHaveBeenCalled();
  });

  it('ignores a copy in Redis that is not what it writes, and reads', async () => {
    const read = jest.fn(async (_p: CapsCopy | null, now: number) => capsCopy(now));
    const h = loopOf(read);
    h.store.set(PERPS_CAPS_KEY, JSON.stringify({ v: 0 }));
    await h.loop.tick();
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('PerpsReferenceReader', () => {
  it('reads the limits copy with the other two, and drops it once it would have left Redis', async () => {
    const entries = [...referenceStoreEntries(CAPS_AT), [PERPS_LIMITS_KEY, JSON.stringify(limitsCopy(CAPS_AT))] as [string, string]];
    const { reader, state } = readerOver(entries);
    expect((await reader.get()).limits?.readAt).toBe(CAPS_AT);
    expect((await reader.get()).limits?.dexes.get('xyz')?.totalOiCapUsd).toBe(10_000_000_000);
    state.now = CAPS_AT + PERPS_LIMITS_REDIS_TTL_S * 1000 + 1;
    state.entries.delete(PERPS_LIMITS_KEY);
    state.fail = true;
    expect((await reader.get()).limits).toBeNull();
  });

  function readerOver(entries: Array<[string, string]>) {
    const state = { now: CAPS_AT + 60_000, entries: new Map(entries), fail: false, reads: 0 };
    const reader = new PerpsReferenceReader(
      async (keys) => {
        state.reads++;
        if (state.fail) return null;
        return keys.map((key) => state.entries.get(key) ?? null);
      },
      () => state.now
    );
    return { reader, state };
  }

  it('reads Redis once for any number of callers within a minute, and again after', async () => {
    const { reader, state } = readerOver(referenceStoreEntries(CAPS_AT));
    await Promise.all([reader.get(), reader.get(), reader.get()]);
    await reader.get();
    expect(state.reads).toBe(1);
    state.now += REFERENCE_READ_MEMO_MS;
    await reader.get();
    expect(state.reads).toBe(2);
  });

  it('serves each copy as a view with its time, and null for the copy that is missing', async () => {
    const { reader } = readerOver(referenceStoreEntries(CAPS_AT));
    const both = await reader.get();
    expect(both.caps?.readAt).toBe(CAPS_AT);
    expect(both.categories?.readAt).toBe(CAPS_AT - 60_000);
    const { reader: capsOnly } = readerOver(referenceStoreEntries(CAPS_AT).filter(([key]) => key === PERPS_CAPS_KEY));
    expect(await capsOnly.get()).toMatchObject({ categories: null, caps: { readAt: CAPS_AT } });
  });

  it('ignores a copy that is not what the loops write, or not JSON, and keeps the other', async () => {
    const { reader } = readerOver([[PERPS_CAPS_KEY, '{not json'], [PERPS_CATEGORIES_KEY, JSON.stringify(categoriesCopy(CAPS_AT))]]);
    expect(await reader.get()).toMatchObject({ caps: null, categories: { readAt: CAPS_AT } });
    const { reader: wrong } = readerOver([[PERPS_CAPS_KEY, JSON.stringify({ capsReadAt: 'x' })]]);
    expect((await wrong.get()).caps).toBeNull();
  });

  it('keeps the last views while Redis cannot be read, until the copy would have left Redis', async () => {
    const { reader, state } = readerOver(referenceStoreEntries(CAPS_AT));
    await reader.get();
    state.fail = true;
    state.now += REFERENCE_READ_MEMO_MS;
    expect((await reader.get()).caps?.readAt).toBe(CAPS_AT);
    state.now = CAPS_AT + PERPS_CAPS_REDIS_TTL_S * 1000 + 1;
    const late = await reader.get();
    expect(late.caps).toBeNull();
    // Categories live six hours in Redis.
    expect(late.categories?.readAt).toBe(CAPS_AT - 60_000);
    state.now = CAPS_AT - 60_000 + PERPS_CATEGORIES_REDIS_TTL_S * 1000 + 1;
    expect((await reader.get()).categories).toBeNull();
  });

  it('serves nothing, not an error, when Redis has never been readable', async () => {
    const { reader, state } = readerOver([]);
    state.fail = true;
    expect(await reader.get()).toEqual({ caps: null, categories: null, limits: null });
  });
});
