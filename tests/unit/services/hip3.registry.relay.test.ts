/**
 * The DEX registry loop reads through HypeDexer's `/info` relay first and Hyperliquid only as the fallback (rule of the
 * product owner, 2026-12-08). The real relay client runs over a fake `fetch` (its breaker, its payload checks), the
 * Hyperliquid reads, Redis, the lock and the clock are fakes: nothing here calls an upstream.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import relayRecording from '../../fixtures/hip3/relay-reads-2026-12-08.json';
import { HIP3_REGISTRY_EVERY_MS, HIP3_REGISTRY_KEY } from '../../../src/constants/hip3';
import { registryCopySchema, type RegistryCopy } from '../../../src/contracts/hip3/registry';
import { registryBlock } from '../../../src/services/hip3/hip3.reference';
import { Hip3RegistryService, registryReader, type RegistryReads } from '../../../src/services/hip3/hip3.registry.service';
import { parseDelegatorSummary, parsePerpDexStatus, registryWantedOf } from '../../../src/services/hip3/hip3.registry.copy';
import { REFERENCE_DEFERRED_RETRY_MS, type ReferenceLoopDeps } from '../../../src/services/perps/perps.reference.service';
import { hyperliquidWeight } from '../../../src/utils/hyperliquid-weight-meter';
import { RECORDED_DEX_CODES, RECORDED_DEX_STATUS, REGISTRY_AT, capsCopyWithRoles, deployerOf, recordedStakeOf } from '../../fixtures/hip3/registry-inputs';
import { RELAY_FAILURES, installFakeRelay, type FakeRelay, type RelayReply, type RelayRequest } from '../../fixtures/relay-first/fake-relay';

const T0 = REGISTRY_AT;
const MINUTE = 60_000;
const CALLS_A_PASS = 19;

const stakeByAddress = (address: string): unknown => {
  const dex = RECORDED_DEX_CODES.find((code) => deployerOf(code) === address);
  if (!dex) throw new Error(`no recorded deployer ${address}`);
  return recordedStakeOf(dex);
};

/** The relay answers every request the way Hyperliquid does (the recorded answers), unless the test says otherwise. */
const relayAnswers = (request: RelayRequest): RelayReply =>
  request.type === 'perpDexStatus'
    ? { json: RECORDED_DEX_STATUS[String(request.dex)] ?? { totalNetDeposit: '1.0' } }
    : { json: stakeByAddress(String(request.user)) };

interface Call {
  type: 'perpDexStatus' | 'delegatorSummary';
  key: string;
  at: number;
}

interface Harness {
  service: Hip3RegistryService;
  clock: { now: number };
  store: Map<string, string>;
  relay: FakeRelay;
  hl: Call[];
  gateAsked: () => number;
  room: { open: boolean };
}

/** The reader on the real relay client and a fake Hyperliquid; the clock moves with every sleep and every answer. */
function harness(reply: RelayReply | ((request: RelayRequest) => RelayReply) = relayAnswers, o: { relayWired?: boolean } = {}): Harness {
  const clock = { now: T0 };
  const store = new Map<string, string>();
  const relay = installFakeRelay(reply);
  const hl: Call[] = [];
  const room = { open: true };
  let asked = 0;
  const deps: ReferenceLoopDeps = {
    store: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => {
        store.set(key, value);
      },
    },
    lock: async (_key, _ttl, run) => {
      await run();
      return true;
    },
    now: () => clock.now,
  };
  const reads: RegistryReads = {
    perpDexStatus: async (dex) => {
      hl.push({ type: 'perpDexStatus', key: dex, at: clock.now });
      clock.now += 150;
      return RECORDED_DEX_STATUS[dex] ?? { totalNetDeposit: '1.0' };
    },
    delegatorSummary: async (user) => {
      hl.push({ type: 'delegatorSummary', key: user, at: clock.now });
      clock.now += 150;
      return stakeByAddress(user);
    },
    relay: o.relayWired === false ? undefined : relay.client,
  };
  const read = registryReader(reads, {
    hasRoom: () => {
      asked += 1;
      return room.open;
    },
    wanted: async () => registryWantedOf(capsCopyWithRoles()),
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
  });
  return { service: new Hip3RegistryService(read, deps), clock, store, relay, hl, gateAsked: () => asked, room };
}

const stored = (h: Harness): RegistryCopy => registryCopySchema.parse(JSON.parse(h.store.get(HIP3_REGISTRY_KEY) as string));
const sourcesOf = (copy: RegistryCopy): Array<string | undefined> => [...Object.values(copy.dexes), ...Object.values(copy.deployers)].map((entry) => entry.source);

let current: Harness | null = null;
afterEach(() => {
  current?.relay.restore();
  current = null;
  jest.restoreAllMocks();
});
const start = (...args: Parameters<typeof harness>): Harness => (current = harness(...args));

describe('the relay is read first', () => {
  it('answers every call of the pass: Hyperliquid is not called, the gate is not asked, every entry says hypedexer', async () => {
    const h = start();
    await h.service.tick();
    expect(h.relay.requests).toHaveLength(CALLS_A_PASS);
    expect(h.hl).toHaveLength(0);
    expect(h.gateAsked()).toBe(0);
    const copy = stored(h);
    expect(copy.complete).toBe(true);
    expect(Object.keys(copy.dexes)).toHaveLength(10);
    expect(Object.keys(copy.deployers)).toHaveLength(9);
    expect(sourcesOf(copy).every((source) => source === 'hypedexer')).toBe(true);
    // The same figures Hyperliquid's own answers give (the recorded ones, which the relay mirrors key for key).
    expect(copy.dexes.xyz.netDepositUsd).toBe(Number(RECORDED_DEX_STATUS.xyz && (RECORDED_DEX_STATUS.xyz as { totalNetDeposit: string }).totalNetDeposit));
  });

  it('keeps the minute between two calls and the order of the calls, which the relay does not change', async () => {
    const h = start();
    await h.service.tick();
    expect(h.relay.requests.map((request) => request.type)).toEqual([...Array(10).fill('perpDexStatus'), ...Array(9).fill('delegatorSummary')]);
    expect(h.clock.now - T0).toBeGreaterThanOrEqual((CALLS_A_PASS - 1) * MINUTE);
  });

  it('is never deferred by a closed gate, a relay read spending no Hyperliquid weight', async () => {
    const h = start();
    h.room.open = false;
    await h.service.tick();
    expect(h.hl).toHaveLength(0);
    expect(h.gateAsked()).toBe(0);
    expect(stored(h).complete).toBe(true);
  });
});

describe('a failed relay read falls back to Hyperliquid for that same read', () => {
  it.each(RELAY_FAILURES)('after $kind: the read goes to Hyperliquid, the entry keeps no source (Hyperliquid), the gate is asked once for it', async ({ reply }) => {
    // Only the first call fails; the others are answered, so the pass shows one fallback among relay reads.
    let first = true;
    const h = start((request) => {
      if (first) {
        first = false;
        return reply;
      }
      return relayAnswers(request);
    });
    await h.service.tick();
    expect(h.hl).toHaveLength(1);
    expect(h.hl[0].type).toBe('perpDexStatus');
    expect(h.gateAsked()).toBe(1);
    const copy = stored(h);
    expect(copy.complete).toBe(true);
    expect(sourcesOf(copy).filter((source) => source === undefined)).toHaveLength(1);
    expect(sourcesOf(copy).filter((source) => source === 'hypedexer')).toHaveLength(CALLS_A_PASS - 1);
  });

  it('defers the Hyperliquid fallback over a closed gate and never forces it: no call, the pass waits for the next look', async () => {
    const h = start({ status: 500 });
    h.room.open = false;
    await h.service.tick();
    expect(h.hl).toHaveLength(0);
    expect(h.gateAsked()).toBe(1);
    expect(h.store.has(HIP3_REGISTRY_KEY)).toBe(false);
    h.room.open = true;
    h.clock.now += REFERENCE_DEFERRED_RETRY_MS;
    await h.service.tick();
    expect(h.hl.length).toBeGreaterThan(0);
  });
});

describe('the breaker of the relay', () => {
  it('sends the reads straight to Hyperliquid after repeated failures, then tries the relay again after the cool-down', async () => {
    let wallClock = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => wallClock);
    const h = start({ status: 500 });
    await h.service.tick();
    // The breaker opens after 5 failed relay calls: the other 14 reads of the pass never reach the relay.
    expect(h.relay.requests).toHaveLength(5);
    expect(h.hl).toHaveLength(CALLS_A_PASS);
    expect(sourcesOf(stored(h)).every((source) => source === undefined)).toBe(true);
    // After the cool-down (30 s) the relay is tried again, and answers: the next pass is on the relay.
    wallClock += 31_000;
    h.relay.replyWith(relayAnswers);
    h.clock.now += HIP3_REGISTRY_EVERY_MS;
    const before = h.hl.length;
    await h.service.tick();
    expect(h.relay.requests.length).toBe(5 + CALLS_A_PASS);
    expect(h.hl).toHaveLength(before);
    expect(sourcesOf(stored(h)).every((source) => source === 'hypedexer')).toBe(true);
  });
});

describe('the setting that chooses the source', () => {
  it('with no relay wired (HIP3_REGISTRY_SOURCE=hyperliquid) reads Hyperliquid alone, behind the gate, as before', async () => {
    const h = start(relayAnswers, { relayWired: false });
    await h.service.tick();
    expect(h.relay.requests).toHaveLength(0);
    expect(h.hl).toHaveLength(CALLS_A_PASS);
    expect(h.gateAsked()).toBe(CALLS_A_PASS);
    expect(sourcesOf(stored(h)).every((source) => source === undefined)).toBe(true);
  });
});

describe('the default wiring follows HIP3_REGISTRY_SOURCE', () => {
  const urlsOfADefaultPass = async (setting: string | undefined): Promise<string[]> => {
    if (setting === undefined) delete process.env.HIP3_REGISTRY_SOURCE;
    else process.env.HIP3_REGISTRY_SOURCE = setting;
    const h = start();
    // The default reads (the real clients), with the loop's other dependencies faked; the fake fetch answers whoever asks.
    const read = registryReader(undefined, {
      hasRoom: () => true,
      wanted: async () => registryWantedOf(capsCopyWithRoles()),
      now: () => h.clock.now,
      sleep: async (ms) => {
        h.clock.now += ms;
      },
    });
    await read(null, h.clock.now);
    return h.relay.urls;
  };
  afterEach(() => delete process.env.HIP3_REGISTRY_SOURCE);

  it('is the relay with no setting, and Hyperliquid alone with the setting on hyperliquid', async () => {
    const relayed = await urlsOfADefaultPass(undefined);
    expect(relayed).toHaveLength(CALLS_A_PASS);
    expect(relayed.some((url) => url.includes('hyperliquid.xyz'))).toBe(false);
    current?.relay.restore();
    const direct = await urlsOfADefaultPass('hyperliquid');
    expect(direct).toHaveLength(CALLS_A_PASS);
    expect(direct.every((url) => url.includes('hyperliquid.xyz'))).toBe(true);
  });
});

describe('the weight with the relay down (the degraded mode)', () => {
  it('is the load of before the relay: one Hyperliquid call a minute, 20 weight, 380 for a pass an hour', async () => {
    const h = start({ status: 500 });
    await h.service.tick();
    // A simulated hour: a look every minute after the pass, which must call nothing more until the next hour.
    for (let i = 0; i < 60; i += 1) {
      h.clock.now += MINUTE;
      await h.service.tick();
    }
    const perMinute = new Map<number, number>();
    for (const call of h.hl) perMinute.set(Math.floor((call.at - T0) / MINUTE), (perMinute.get(Math.floor((call.at - T0) / MINUTE)) ?? 0) + hyperliquidWeight(call.type));
    expect(Math.max(...perMinute.values())).toBe(20);
    const weight = h.hl.reduce((sum, call) => sum + hyperliquidWeight(call.type), 0);
    expect(weight).toBeLessThanOrEqual(2 * CALLS_A_PASS * 20);
    // The first pass alone: 19 calls, 380 weight.
    expect(h.hl.filter((call) => call.at < T0 + 20 * MINUTE).reduce((sum, call) => sum + hyperliquidWeight(call.type), 0)).toBe(380);
  });
});

describe('what each answer says about its source', () => {
  const copyOf = (entries: Array<'hypedexer' | undefined>): RegistryCopy => ({
    readAt: T0,
    complete: true,
    dexes: Object.fromEntries(entries.map((source, i) => [`d${i}`, { readAt: T0, netDepositUsd: 1, ...(source ? { source } : {}) }])),
    deployers: {},
  });

  it('is hypedexer for relayed entries, hyperliquid for an entry with none (a fallback read or a copy from before the relay), both when they mix', () => {
    expect(registryBlock(copyOf(['hypedexer', 'hypedexer']), null, T0).source).toEqual(['hypedexer']);
    expect(registryBlock(copyOf([undefined]), null, T0).source).toEqual(['hyperliquid']);
    expect(registryBlock(copyOf(['hypedexer', undefined]), null, T0).source).toEqual(['hypedexer', 'hyperliquid']);
  });
});

describe('the parsers on the relayed recordings of 2026-12-08', () => {
  it('read the relay answer as they read the Hyperliquid one: the same keys, the figures within the digits that move', () => {
    const rec = relayRecording as unknown as Record<string, { hyperliquid: unknown; relay: unknown }>;
    const status = rec['perpDexStatus-xyz'];
    expect(Object.keys(status.relay as object)).toEqual(Object.keys(status.hyperliquid as object));
    expect(parsePerpDexStatus(status.relay).netDepositUsd).toBeCloseTo(parsePerpDexStatus(status.hyperliquid).netDepositUsd, -5);
    const stake = rec['delegatorSummary-xyz-deployer'];
    expect(parseDelegatorSummary(stake.relay)).toEqual(parseDelegatorSummary(stake.hyperliquid));
  });
});
