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
  capsReader,
  categoriesReader,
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
} from '../../../src/constants/perps.cache';
import { capsCopySchema, type CapsCopy } from '../../../src/contracts/perps/reference';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { CAPS_AT, capsCopy, categoriesCopy, referenceStoreEntries } from '../../fixtures/perps/reference-inputs';

const T0 = Date.UTC(2026, 11, 6, 9, 0, 0);

/** What the indexer and Hyperliquid answer to the loop's reads (shapes measured 2026-12-06). */
const PERP_DEXS = [
  null,
  { name: 'xyz', fullName: 'XYZ', assetToStreamingOiCap: [['xyz:AAPL', '200000000.0']] },
  { name: 'abcd', fullName: 'ABCDEx', assetToStreamingOiCap: [] },
];

function providers(overrides: { perpDexs?: jest.Mock; atCap?: jest.Mock; hlPerpDexs?: jest.Mock; hlAtCap?: jest.Mock; categories?: jest.Mock } = {}) {
  const provider = {
    perpDexs: overrides.perpDexs ?? jest.fn(async () => PERP_DEXS),
    perpsAtOpenInterestCap: overrides.atCap ?? jest.fn(async (dex?: string) => (dex === 'xyz' ? [] : ['HMSTR', 'SAGA'])),
  };
  const hyperliquid = {
    perpDexs: overrides.hlPerpDexs ?? jest.fn(async () => PERP_DEXS),
    perpsAtOpenInterestCap: overrides.hlAtCap ?? jest.fn(async () => ['HMSTR']),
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
    expect(await reader.get()).toEqual({ caps: null, categories: null });
  });
});
