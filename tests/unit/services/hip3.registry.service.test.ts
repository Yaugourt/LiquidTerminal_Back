/**
 * The DEX registry loop: what a pass reads and in what order, the spacing of its calls, the hourly cadence, what the
 * weight gate does, what a failed call keeps, a DEX that appears or leaves between two passes, that two looks never
 * overlap, and that the switch of the section really stops it. Hyperliquid, Redis, the lock and the clock are fakes;
 * nothing here calls an upstream.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import {
  HIP3_REGISTRY_CALL_SPACING_MS,
  HIP3_REGISTRY_EVERY_MS,
  HIP3_REGISTRY_KEY,
  HIP3_REGISTRY_LOCK,
  HIP3_REGISTRY_MAX_CONSECUTIVE_FAILURES,
  HIP3_REGISTRY_REDIS_TTL_S,
  HIP3_REGISTRY_RETRY_MS,
} from '../../../src/constants/hip3';
import { registryCopySchema, type RegistryCopy } from '../../../src/contracts/hip3/registry';
import { Hip3RegistryService, registryReader, type RegistryReads } from '../../../src/services/hip3/hip3.registry.service';
import { registryWantedOf, type RegistryWanted } from '../../../src/services/hip3/hip3.registry.copy';
import { REFERENCE_DEFERRED_RETRY_MS, REFERENCE_FAILED_RETRY_MS, type ReferenceLoopDeps } from '../../../src/services/perps/perps.reference.service';
import { HyperliquidWeightMeter, hyperliquidWeight } from '../../../src/utils/hyperliquid-weight-meter';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import {
  RECORDED_DELEGATOR_SUMMARY,
  RECORDED_DEX_CODES,
  RECORDED_DEX_STATUS,
  REGISTRY_AT,
  capsCopyWithRoles,
  deployerOf,
  recordedStakeOf,
} from '../../fixtures/hip3/registry-inputs';

const T0 = REGISTRY_AT;
const MINUTE = 60_000;
const DEPLOYER_OF_KM = deployerOf('km');

/** The deployer address a recorded stake answer was read for (the answers are by DEX; km stands for km and mkts). */
const stakeByAddress = (address: string): unknown => {
  const dex = RECORDED_DEX_CODES.find((code) => deployerOf(code) === address);
  if (!dex) throw new Error(`no recorded deployer ${address}`);
  return recordedStakeOf(dex);
};

interface Call {
  kind: 'dex' | 'deployer';
  key: string;
  at: number;
}

interface Harness {
  service: Hip3RegistryService;
  clock: { now: number };
  store: Map<string, string>;
  sets: Array<{ key: string; ttl: number }>;
  locks: string[];
  deps: ReferenceLoopDeps;
  calls: Call[];
  sleeps: number[];
  room: { open: boolean | (() => boolean) };
  wanted: { value: RegistryWanted | null };
  fail: { dex: Set<string>; deployer: Set<string>; all: boolean };
  perpDexStatus: jest.Mock<Promise<unknown>, [string]>;
  delegatorSummary: jest.Mock<Promise<unknown>, [string]>;
}

/** A loop with fake reads, a fake Redis, a fake lock, a weight gate, a wanted list and a clock the test moves (a sleep moves it). */
function harness(o: { seed?: RegistryCopy; wanted?: RegistryWanted | null } = {}): Harness {
  const clock = { now: T0 };
  const store = new Map<string, string>();
  if (o.seed) store.set(HIP3_REGISTRY_KEY, JSON.stringify(o.seed));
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
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const room: Harness['room'] = { open: true };
  const wanted: Harness['wanted'] = { value: o.wanted === undefined ? registryWantedOf(capsCopyWithRoles()) : o.wanted };
  const fail: Harness['fail'] = { dex: new Set(), deployer: new Set(), all: false };
  const perpDexStatus = jest.fn(async (dex: string) => {
    calls.push({ kind: 'dex', key: dex, at: clock.now });
    clock.now += 150; // the answer takes a moment
    if (fail.all || fail.dex.has(dex)) throw new Error('HTTP 500');
    return RECORDED_DEX_STATUS[dex] ?? { totalNetDeposit: '1.0' };
  });
  const delegatorSummary = jest.fn(async (user: string) => {
    calls.push({ kind: 'deployer', key: user, at: clock.now });
    clock.now += 150;
    if (fail.all || fail.deployer.has(user)) throw new Error('HTTP 500');
    return RECORDED_DEX_CODES.some((code) => deployerOf(code) === user) ? stakeByAddress(user) : { delegated: '2.0', undelegated: '0.0', totalPendingWithdrawal: '0.0', nPendingWithdrawals: 0 };
  });
  const reads: RegistryReads = { perpDexStatus, delegatorSummary };
  const read = registryReader(reads, {
    hasRoom: () => (typeof room.open === 'function' ? room.open() : room.open),
    wanted: async () => wanted.value,
    now: () => clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.now += ms;
    },
  });
  return { service: new Hip3RegistryService(read, deps), clock, store, sets, locks, deps, calls, sleeps, room, wanted, fail, perpDexStatus, delegatorSummary };
}

const stored = (h: Harness): RegistryCopy => registryCopySchema.parse(JSON.parse(h.store.get(HIP3_REGISTRY_KEY) as string));

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.HIP3_ENABLED;
});

describe('the weight of the two calls', () => {
  it("is 20 for each: the meter has no special weight for either type, so it counts Hyperliquid's documented default", () => {
    expect(hyperliquidWeight('perpDexStatus')).toBe(20);
    expect(hyperliquidWeight('delegatorSummary')).toBe(20);
    // For reference, the types the meter does give another weight: neither call is one of them.
    expect(hyperliquidWeight('l2Book')).toBe(2);
    expect(hyperliquidWeight('userRole')).toBe(60);
  });

  it('is counted by the meter from the body the client sends, with no per-item extra on the answer', () => {
    const meter = new HyperliquidWeightMeter();
    expect(meter.record(JSON.stringify({ type: 'perpDexStatus', dex: 'xyz' }))).toBe('perpDexStatus');
    expect(meter.record(JSON.stringify({ type: 'delegatorSummary', user: deployerOf('xyz') }))).toBe('delegatorSummary');
    meter.recordItems('perpDexStatus', RECORDED_DEX_STATUS.xyz);
    meter.recordItems('delegatorSummary', RECORDED_DELEGATOR_SUMMARY.xyz);
    expect(meter.runningWeight()).toBe(40);
    meter.reset();
  });

  it('makes a whole pass 380 weight an hour, 6.33 a minute, and at most 3 calls (60 weight) in any minute at the loop\'s spacing', () => {
    const calls = 10 + 9;
    expect(calls * hyperliquidWeight('perpDexStatus')).toBe(380);
    expect((calls * 20) / 60).toBeCloseTo(6.33, 2);
    // Calls start at least HIP3_REGISTRY_CALL_SPACING_MS apart, so a window of 60 s holds at most this many starts.
    const startsInAMinute = Math.ceil(MINUTE / HIP3_REGISTRY_CALL_SPACING_MS);
    expect(startsInAMinute).toBe(3);
    expect(startsInAMinute * 20).toBe(60);
  });
});

describe('the Hyperliquid reads', () => {
  afterEach(() => jest.restoreAllMocks());

  it('asks Hyperliquid for exactly `{ type: "perpDexStatus", dex }` and `{ type: "delegatorSummary", user }` on the info endpoint', async () => {
    const { BaseApiService } = await import('../../../src/core/base.api.service');
    const post = jest.spyOn(BaseApiService.prototype, 'post').mockResolvedValue({});
    const { HyperliquidReferenceClient } = await import('../../../src/clients/hyperliquid/perp/perp.reference.client');
    const client = new HyperliquidReferenceClient();
    await client.perpDexStatus('xyz');
    await client.delegatorSummary(deployerOf('xyz'));
    expect(post.mock.calls).toEqual([
      ['', { type: 'perpDexStatus', dex: 'xyz' }],
      ['', { type: 'delegatorSummary', user: '0x88806a71d74ad0a510b350545c9ae490912f0888' }],
    ]);
  });
});

describe('the registry loop, a first pass', () => {
  it('reads the 10 DEX and then the 9 distinct deployers, once each, under a renewed lock, and keeps one copy in Redis for six hours', async () => {
    const h = harness();
    await h.service.tick();
    expect(h.perpDexStatus.mock.calls.map(([dex]) => dex)).toEqual(RECORDED_DEX_CODES);
    expect(h.delegatorSummary).toHaveBeenCalledTimes(9);
    const readUsers = h.delegatorSummary.mock.calls.map(([user]) => user);
    expect(new Set(readUsers).size).toBe(9);
    // km and mkts share one deployer, which is asked once.
    expect(readUsers.filter((user) => user === DEPLOYER_OF_KM)).toHaveLength(1);
    expect(h.locks).toEqual([`${HIP3_REGISTRY_LOCK}:true`]);
    expect(h.sets).toEqual([{ key: HIP3_REGISTRY_KEY, ttl: HIP3_REGISTRY_REDIS_TTL_S }]);
    expect(HIP3_REGISTRY_REDIS_TTL_S).toBe(6 * 3600);
  });

  it('keeps the recorded figures with the time of each call, and dates the copy when the pass began', async () => {
    const h = harness();
    await h.service.tick();
    const copy = stored(h);
    expect(copy.readAt).toBe(T0);
    expect(copy.complete).toBe(true);
    expect(copy.dexes.xyz).toEqual({ readAt: h.calls[0].at + 150, netDepositUsd: 1008909440.419056 });
    expect(copy.dexes.abcd.netDepositUsd).toBe(0.01);
    expect(copy.deployers[deployerOf('xyz')]).toMatchObject({ delegatedHype: 503044.11257063, pendingWithdrawalHype: 0, nPendingWithdrawals: 0 });
    expect(copy.deployers[deployerOf('vntl')]).toMatchObject({ pendingWithdrawalHype: 123.09731371, nPendingWithdrawals: 4 });
    // Every entry has a read time of its own, and they all differ: the calls are made one after the other.
    const times = [...Object.values(copy.dexes), ...Object.values(copy.deployers)].map((entry) => entry.readAt);
    expect(new Set(times).size).toBe(19);
    expect(Math.min(...times)).toBeGreaterThan(T0);
  });

  it('spaces its calls: every call starts at least 20 s after the one before, no minute holds more than 3, and the pass takes about 6 minutes', async () => {
    const h = harness();
    await h.service.tick();
    expect(h.calls).toHaveLength(19);
    expect(h.sleeps).toEqual(Array(18).fill(HIP3_REGISTRY_CALL_SPACING_MS));
    for (let i = 1; i < h.calls.length; i += 1) expect(h.calls[i].at - h.calls[i - 1].at).toBeGreaterThanOrEqual(HIP3_REGISTRY_CALL_SPACING_MS);
    for (const call of h.calls) expect(h.calls.filter((other) => other.at >= call.at && other.at < call.at + MINUTE).length).toBeLessThanOrEqual(3);
    expect(h.calls[18].at - h.calls[0].at).toBeLessThan(7 * MINUTE);
  });

  it('reads nothing before its first call without waiting: the first call is made at once', async () => {
    const h = harness();
    await h.service.tick();
    expect(h.calls[0].at).toBe(T0);
  });
});

describe('the cadence', () => {
  it('reads again an hour after the pass began, not before, and the look every minute in between reads nothing', async () => {
    const h = harness();
    await h.service.tick();
    const afterFirst = h.calls.length;
    for (let minute = 0; minute < 50; minute += 1) {
      h.clock.now += MINUTE;
      await h.service.tick();
    }
    expect(h.calls.length).toBe(afterFirst);
    h.clock.now = T0 + HIP3_REGISTRY_EVERY_MS - 1;
    await h.service.tick();
    expect(h.calls.length).toBe(afterFirst);
    h.clock.now = T0 + HIP3_REGISTRY_EVERY_MS;
    await h.service.tick();
    expect(h.calls.length).toBe(2 * afterFirst);
    expect(stored(h).readAt).toBe(T0 + HIP3_REGISTRY_EVERY_MS);
    expect(HIP3_REGISTRY_EVERY_MS).toBe(3_600_000);
  });

  it('serves the copy another instance wrote an hour ago minus a minute without reading: only the lock holder reads', async () => {
    const first = harness();
    await first.service.tick();
    const seeded = harness({ seed: stored(first) });
    seeded.clock.now = T0 + HIP3_REGISTRY_EVERY_MS - MINUTE;
    await seeded.service.tick();
    expect(seeded.calls).toEqual([]);
  });
});

describe('the weight gate', () => {
  it('defers a pass that finds no room before its first call: no call, no copy, and the loop looks again in a minute', async () => {
    const h = harness();
    h.room.open = false;
    await h.service.tick();
    expect(h.calls).toEqual([]);
    expect(h.sets).toEqual([]);
    h.room.open = true;
    h.clock.now += REFERENCE_DEFERRED_RETRY_MS - 1;
    await h.service.tick();
    expect(h.calls).toEqual([]);
    h.clock.now += 1;
    await h.service.tick();
    expect(h.calls).toHaveLength(19);
  });

  it('asks the gate before every call, not only the first', async () => {
    const gate = jest.fn(() => true);
    const h = harness();
    h.room.open = gate;
    await h.service.tick();
    expect(gate).toHaveBeenCalledTimes(19);
  });

  it('stops a pass the gate closes half way, writes what it read, leaves the rest with its older entries, and completes it ten minutes later', async () => {
    const h = harness();
    let asked = 0;
    h.room.open = () => (asked += 1) <= 7;
    await h.service.tick();
    expect(h.calls).toHaveLength(7);
    const cut = stored(h);
    expect(cut.complete).toBe(false);
    expect(Object.keys(cut.dexes)).toEqual(RECORDED_DEX_CODES.slice(0, 7));

    // The gate opens: the loop looks again after the retry delay (the copy is incomplete), and reads only the 12 left.
    h.room.open = true;
    h.clock.now = T0 + HIP3_REGISTRY_RETRY_MS - 1;
    await h.service.tick();
    expect(h.calls).toHaveLength(7);
    h.clock.now += 1;
    await h.service.tick();
    expect(h.calls).toHaveLength(19);
    expect(new Set(h.calls.map((call) => `${call.kind}:${call.key}`)).size).toBe(19);
    const done = stored(h);
    expect(done.complete).toBe(true);
    // The seven first entries were not read again: their dates are those of the first pass.
    expect(done.dexes.xyz.readAt).toBe(cut.dexes.xyz.readAt);
  });

  it('never forces: with the gate shut for hours the copy is simply not renewed', async () => {
    const h = harness();
    await h.service.tick();
    h.room.open = false;
    const before = h.calls.length;
    for (let minute = 0; minute < 180; minute += 1) {
      h.clock.now += MINUTE;
      await h.service.tick();
    }
    expect(h.calls.length).toBe(before);
  });
});

describe('a failed call', () => {
  async function secondPass(h: Harness): Promise<{ first: RegistryCopy; second: RegistryCopy }> {
    await h.service.tick();
    const first = stored(h);
    h.clock.now = T0 + HIP3_REGISTRY_EVERY_MS;
    return { first, second: first };
  }

  it('keeps that entry\'s older value with its own older date while every other entry advances, and never drops the DEX', async () => {
    const h = harness();
    const { first } = await secondPass(h);
    h.fail.dex.add('vntl');
    h.fail.deployer.add(deployerOf('cash'));
    await h.service.tick();
    const second = stored(h);
    expect(Object.keys(second.dexes)).toHaveLength(10);
    expect(Object.keys(second.deployers)).toHaveLength(9);
    expect(second.dexes.vntl).toEqual(first.dexes.vntl);
    expect(second.dexes.vntl.readAt).toBeLessThan(T0 + HIP3_REGISTRY_EVERY_MS);
    expect(second.deployers[deployerOf('cash')]).toEqual(first.deployers[deployerOf('cash')]);
    for (const dex of RECORDED_DEX_CODES.filter((code) => code !== 'vntl')) expect(second.dexes[dex].readAt).toBeGreaterThanOrEqual(T0 + HIP3_REGISTRY_EVERY_MS);
    for (const address of Object.keys(second.deployers).filter((address) => address !== deployerOf('cash'))) {
      expect(second.deployers[address].readAt).toBeGreaterThanOrEqual(T0 + HIP3_REGISTRY_EVERY_MS);
    }
    // The pass says it is incomplete, and warns once.
    expect(second.complete).toBe(false);
    expect(logDeduplicator.warn).toHaveBeenCalledTimes(1);
  });

  it('is tried again after ten minutes, only that call is made, and the entry then advances', async () => {
    const h = harness();
    await secondPass(h);
    h.fail.dex.add('vntl');
    await h.service.tick();
    const callsAfterSecond = h.calls.length;
    h.fail.dex.clear();
    h.clock.now += HIP3_REGISTRY_RETRY_MS;
    await h.service.tick();
    expect(h.calls.slice(callsAfterSecond)).toEqual([{ kind: 'dex', key: 'vntl', at: expect.any(Number) }]);
    const healed = stored(h);
    expect(healed.complete).toBe(true);
    expect(healed.dexes.vntl.readAt).toBeGreaterThanOrEqual(T0 + HIP3_REGISTRY_EVERY_MS + HIP3_REGISTRY_RETRY_MS);
    expect(logDeduplicator.info).toHaveBeenCalledWith('HIP-3 registry: every entry is read again');
  });

  it('keeps the older entry when the answer is not the recorded shape (an empty object, an error body)', async () => {
    const h = harness();
    const { first } = await secondPass(h);
    h.delegatorSummary.mockImplementation(async (user) => {
      h.calls.push({ kind: 'deployer', key: user, at: h.clock.now });
      return user === deployerOf('xyz') ? {} : user === deployerOf('io') ? { error: 'boom' } : stakeByAddress(user);
    });
    h.perpDexStatus.mockImplementation(async (dex) => {
      h.calls.push({ kind: 'dex', key: dex, at: h.clock.now });
      return dex === 'abcd' ? null : RECORDED_DEX_STATUS[dex];
    });
    await h.service.tick();
    const second = stored(h);
    expect(second.deployers[deployerOf('xyz')]).toEqual(first.deployers[deployerOf('xyz')]);
    expect(second.deployers[deployerOf('io')]).toEqual(first.deployers[deployerOf('io')]);
    expect(second.dexes.abcd).toEqual(first.dexes.abcd);
    expect(second.dexes.xyz.readAt).toBeGreaterThan(first.dexes.xyz.readAt);
  });

  it('never writes a figure it did not read: a first pass in which a DEX fails leaves it absent, not 0, and the pass incomplete', async () => {
    const h = harness();
    h.fail.dex.add('flx');
    await h.service.tick();
    const copy = stored(h);
    expect('flx' in copy.dexes).toBe(false);
    expect(Object.keys(copy.dexes)).toHaveLength(9);
    expect(copy.complete).toBe(false);
  });

  it('stops after two failures in a row (Hyperliquid is not answering, and a failed call still spends weight)', async () => {
    const h = harness();
    await h.service.tick();
    h.clock.now = T0 + HIP3_REGISTRY_EVERY_MS;
    const before = h.calls.length;
    h.fail.all = true;
    await h.service.tick();
    // Nothing was read: the pass throws, the copy of the first pass stands untouched, and only two calls were made.
    expect(h.calls.length - before).toBe(HIP3_REGISTRY_MAX_CONSECUTIVE_FAILURES);
    expect(stored(h).readAt).toBe(T0);
    expect(logDeduplicator.warn).toHaveBeenCalledWith('Perps reference: the read failed, the last copy is kept until it works again', expect.objectContaining({ read: 'hip3 registry' }));
  });

  it('tries a pass that read nothing again after two minutes, with two calls at most each time (20 weight a minute while Hyperliquid fails, 60 if every call is retried three times)', async () => {
    const h = harness();
    h.fail.all = true;
    await h.service.tick();
    expect(h.calls).toHaveLength(2);
    h.clock.now += REFERENCE_FAILED_RETRY_MS - 1;
    await h.service.tick();
    expect(h.calls).toHaveLength(2);
    h.clock.now += 1;
    await h.service.tick();
    expect(h.calls).toHaveLength(4);
    h.fail.all = false;
    h.clock.now += REFERENCE_FAILED_RETRY_MS;
    await h.service.tick();
    expect(stored(h).complete).toBe(true);
  });
});

describe('a DEX that appears or disappears between two passes', () => {
  it('reads a new DEX and its new deployer at the next pass, and drops a DEX that left, with its deployer when no other DEX names it', async () => {
    const h = harness();
    await h.service.tick();
    const base = registryWantedOf(capsCopyWithRoles()) as RegistryWanted;
    h.wanted.value = { dexes: [...base.dexes.filter((dex) => dex !== 'flx'), 'newdex'], deployers: [...base.deployers.filter((address) => address !== deployerOf('flx')), '0xnewdeployer'] };
    h.clock.now = T0 + HIP3_REGISTRY_EVERY_MS;
    h.calls.length = 0;
    await h.service.tick();
    const copy = stored(h);
    expect('flx' in copy.dexes).toBe(false);
    expect(deployerOf('flx') in copy.deployers).toBe(false);
    expect(copy.dexes.newdex).toBeDefined();
    expect(copy.deployers['0xnewdeployer']).toBeDefined();
    expect(Object.keys(copy.dexes)).toHaveLength(10);
    expect(h.calls.some((call) => call.key === 'flx')).toBe(false);
  });

  it('leaves a DEX that appears in the middle of the hour to the next pass: a complete copy waits for its hour', async () => {
    const h = harness();
    await h.service.tick();
    const base = registryWantedOf(capsCopyWithRoles()) as RegistryWanted;
    h.wanted.value = { dexes: [...base.dexes, 'newdex'], deployers: base.deployers };
    h.clock.now = T0 + 20 * MINUTE;
    await h.service.tick();
    expect(stored(h).dexes.newdex).toBeUndefined();
    h.clock.now = T0 + HIP3_REGISTRY_EVERY_MS;
    await h.service.tick();
    expect(stored(h).dexes.newdex).toBeDefined();
  });

  it('reads only the DEX when the caps copy names no deployer (it predates the roles), and keeps stake absent rather than 0', async () => {
    const h = harness({ wanted: { dexes: RECORDED_DEX_CODES, deployers: [] } });
    await h.service.tick();
    expect(h.delegatorSummary).not.toHaveBeenCalled();
    expect(h.perpDexStatus).toHaveBeenCalledTimes(10);
    expect(Object.keys(stored(h).deployers)).toEqual([]);
  });

  it('waits for the caps copy when there is none yet: no call, no copy, a look again in a minute', async () => {
    const h = harness({ wanted: null });
    await h.service.tick();
    expect(h.calls).toEqual([]);
    expect(h.sets).toEqual([]);
    h.wanted.value = registryWantedOf(capsCopyWithRoles());
    h.clock.now += REFERENCE_DEFERRED_RETRY_MS;
    await h.service.tick();
    expect(h.calls).toHaveLength(19);
  });
});

describe('overlap and the switch of the section', () => {
  it('never has two passes in flight: a look that comes while one runs reads nothing', async () => {
    const h = harness();
    let release: () => void = () => undefined;
    const gateOpened = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.perpDexStatus.mockImplementationOnce(async () => {
      await gateOpened;
      return RECORDED_DEX_STATUS.xyz;
    });
    const first = h.service.tick();
    await new Promise((resolve) => setImmediate(resolve));
    await h.service.tick();
    await h.service.tick();
    expect(h.perpDexStatus).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(h.sets).toHaveLength(1);
    expect(h.calls.length).toBe(18); // the first, held, call is not in the log: 9 + 9 others
  });

  describe('the switch', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('HIP3_ENABLED=false starts nothing: no tick, no Redis read, no lock, no call to Hyperliquid, however long it waits', async () => {
      process.env.HIP3_ENABLED = 'false';
      const h = harness();
      h.service.startPolling();
      await jest.advanceTimersByTimeAsync(3 * 60 * MINUTE);
      expect(h.perpDexStatus).not.toHaveBeenCalled();
      expect(h.delegatorSummary).not.toHaveBeenCalled();
      expect(h.deps.store.get).not.toHaveBeenCalled();
      expect(h.deps.store.set).not.toHaveBeenCalled();
      expect(h.locks).toEqual([]);
      expect(logDeduplicator.info).toHaveBeenCalledWith('HIP-3 registry read disabled (HIP3_ENABLED=false)');
    });

    it('on, it reads at once and stops reading when it is stopped', async () => {
      const h = harness();
      h.service.startPolling();
      await jest.advanceTimersByTimeAsync(0);
      expect(h.perpDexStatus).toHaveBeenCalledTimes(10);
      h.service.stopPolling();
      h.clock.now += 2 * HIP3_REGISTRY_EVERY_MS;
      await jest.advanceTimersByTimeAsync(10 * MINUTE);
      expect(h.perpDexStatus).toHaveBeenCalledTimes(10);
    });
  });
});
