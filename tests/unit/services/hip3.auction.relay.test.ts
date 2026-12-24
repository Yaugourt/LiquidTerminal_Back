/**
 * The deploy auction loop reads the state through HypeDexer's `/info` relay first and Hyperliquid only as the fallback
 * (rule of the product owner, 2026-12-08). The real relay client runs over a fake `fetch`; Hyperliquid, the data
 * indexer's history, Redis, the lock and the clock are fakes: nothing here calls an upstream.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import relayRecording from '../../fixtures/hip3/relay-reads-2026-12-08.json';
import { HIP3_AUCTION_EVERY_MS, HIP3_AUCTION_FORMULA_TOLERANCE_HYPE, HIP3_AUCTION_KEY } from '../../../src/constants/hip3';
import { auctionCopySchema, type AuctionCopy } from '../../../src/contracts/hip3/auctions';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { auctionCurrentBlock, auctionSlotOf, checkAuctionFormula, parseAuctionState } from '../../../src/services/hip3/hip3.auction';
import { Hip3AuctionService, HIP3_AUCTION_SOURCE_ENV, auctionReader, type AuctionReads } from '../../../src/services/hip3/hip3.auction.service';
import { REFERENCE_DEFERRED_RETRY_MS, ReferenceDeferred, type ReferenceLoopDeps } from '../../../src/services/perps/perps.reference.service';
import { hyperliquidWeight } from '../../../src/utils/hyperliquid-weight-meter';
import { RECORDED_HISTORY, RECORDED_STATE_AT } from '../../fixtures/hip3/auction-inputs';
import { RELAY_FAILURES, installFakeRelay, type FakeRelay, type RelayReply } from '../../fixtures/relay-first/fake-relay';

const SLOT_START_S = 1_796_536_800;
const DURATION_S = 111_600;
const T0 = RECORDED_STATE_AT;
const MINUTE = 60_000;

/** The answer for the recorded slot at `at`, `currentGas` worked out by the test's own arithmetic (the floor plus the fall still to come). */
const stateAt = (at: number): Record<string, unknown> => ({
  startTimeSeconds: SLOT_START_S,
  durationSeconds: DURATION_S,
  startGas: '1000.0',
  currentGas: String(500 + (500 * ((SLOT_START_S + DURATION_S) * 1000 - at)) / (DURATION_S * 1000)),
  endGas: null,
});

interface Harness {
  service: Hip3AuctionService;
  clock: { now: number };
  store: Map<string, string>;
  relay: FakeRelay;
  /** Hyperliquid reads, with the time each was made. */
  hl: number[];
  gateAsked: () => number;
  room: { open: boolean };
  history: jest.Mock<Promise<unknown>, [number]>;
}

/** Latency of the relay and of Hyperliquid: the clock moves while a read is in flight. */
function harness(o: { reply?: RelayReply | (() => RelayReply); relayAgeMs?: number; relayLatencyMs?: number; relayWired?: boolean } = {}): Harness {
  const clock = { now: T0 };
  const store = new Map<string, string>();
  const relay = installFakeRelay(o.reply ?? (() => ({ json: stateAt(clock.now - (o.relayAgeMs ?? 0)) })));
  const hl: number[] = [];
  const room = { open: true };
  let asked = 0;
  const history = jest.fn(async () => RECORDED_HISTORY);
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
  const reads: AuctionReads = {
    state: async () => {
      hl.push(clock.now);
      clock.now += 300;
      return stateAt(clock.now);
    },
    relay:
      o.relayWired === false
        ? undefined
        : {
            state: async () => {
              const answer = await relay.client.perpDeployAuctionStatus();
              clock.now += o.relayLatencyMs ?? 0;
              return answer;
            },
          },
    history,
  };
  const read = auctionReader(reads, {
    hasRoom: () => {
      asked += 1;
      return room.open;
    },
    historyEnabled: () => true,
    clock: () => clock.now,
  });
  return { service: new Hip3AuctionService(read, deps), clock, store, relay, hl, gateAsked: () => asked, room, history };
}

const stored = (h: Harness): AuctionCopy => auctionCopySchema.parse(JSON.parse(h.store.get(HIP3_AUCTION_KEY) as string));

let current: Harness | null = null;
afterEach(() => {
  current?.relay.restore();
  current = null;
  jest.restoreAllMocks();
  delete process.env[HIP3_AUCTION_SOURCE_ENV];
});
const start = (o?: Parameters<typeof harness>[0]): Harness => (current = harness(o));

describe('the relay is read first', () => {
  it('answers the state: Hyperliquid is not called, the gate is not asked, the copy says hypedexer', async () => {
    const h = start();
    await h.service.tick();
    expect(h.relay.requests).toEqual([{ type: 'perpDeployAuctionStatus' }]);
    expect(h.hl).toHaveLength(0);
    expect(h.gateAsked()).toBe(0);
    expect(stored(h).source).toBe('hypedexer');
    expect(stored(h).state.startTimeSeconds).toBe(SLOT_START_S);
    // The past slots still come from the data indexer's own route.
    expect(h.history).toHaveBeenCalledTimes(1);
  });

  it('is never deferred by a closed gate, a relay read spending no Hyperliquid weight', async () => {
    const h = start();
    h.room.open = false;
    await h.service.tick();
    expect(h.hl).toHaveLength(0);
    expect(h.gateAsked()).toBe(0);
    expect(h.store.has(HIP3_AUCTION_KEY)).toBe(true);
  });
});

describe('a failed relay read falls back to Hyperliquid for that same read', () => {
  it.each(RELAY_FAILURES)('after $kind: Hyperliquid is read once, behind the gate, and the copy keeps no source (Hyperliquid)', async ({ reply }) => {
    const h = start({ reply });
    await h.service.tick();
    expect(h.hl).toHaveLength(1);
    expect(h.gateAsked()).toBe(1);
    const copy = stored(h);
    expect(copy.source).toBeUndefined();
    expect(copy.state.startTimeSeconds).toBe(SLOT_START_S);
  });

  it('defers the Hyperliquid fallback over a closed gate and never forces it, then reads it at the next look', async () => {
    const h = start({ reply: { status: 500 } });
    h.room.open = false;
    await h.service.tick();
    expect(h.hl).toHaveLength(0);
    expect(h.store.has(HIP3_AUCTION_KEY)).toBe(false);
    h.room.open = true;
    h.clock.now += REFERENCE_DEFERRED_RETRY_MS;
    await h.service.tick();
    expect(h.hl).toHaveLength(1);
  });

  it('fails the pass, keeping the last copy, when neither source answers a state this version reads', async () => {
    const read = auctionReader({ state: async () => ({ nope: 1 }), relay: { state: async () => ({ nope: 1 }) }, history: async () => [] }, { hasRoom: () => true, historyEnabled: () => false, clock: () => T0 });
    await expect(read(null, T0)).rejects.not.toBeInstanceOf(ReferenceDeferred);
  });
});

describe('the breaker of the relay', () => {
  it('sends the reads straight to Hyperliquid after repeated failures, then tries the relay again after the cool-down', async () => {
    let wallClock = 5_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => wallClock);
    const h = start({ reply: { status: 500 } });
    for (let i = 0; i < 8; i += 1) {
      await h.service.tick();
      h.clock.now += HIP3_AUCTION_EVERY_MS;
    }
    // Five failed relay reads open the breaker; the three after it never reach the relay.
    expect(h.relay.requests).toHaveLength(5);
    expect(h.hl).toHaveLength(8);
    wallClock += 31_000;
    h.relay.replyWith(() => ({ json: stateAt(h.clock.now) }));
    await h.service.tick();
    expect(h.relay.requests).toHaveLength(6);
    expect(h.hl).toHaveLength(8);
    expect(stored(h).source).toBe('hypedexer');
  });
});

describe('the setting that chooses the source', () => {
  it('with no relay wired (HIP3_AUCTION_SOURCE=hyperliquid) reads Hyperliquid alone, behind the gate, as before', async () => {
    const h = start({ relayWired: false });
    await h.service.tick();
    expect(h.relay.requests).toHaveLength(0);
    expect(h.hl).toHaveLength(1);
    expect(h.gateAsked()).toBe(1);
    expect(stored(h).source).toBeUndefined();
  });

  it('is read by the default wiring: the relay with no setting, Hyperliquid alone with hyperliquid', async () => {
    for (const [setting, onHyperliquid] of [[undefined, false], ['hyperliquid', true]] as const) {
      const h = start();
      if (setting) process.env[HIP3_AUCTION_SOURCE_ENV] = setting;
      else delete process.env[HIP3_AUCTION_SOURCE_ENV];
      const read = auctionReader(undefined, { hasRoom: () => true, historyEnabled: () => false, clock: () => h.clock.now });
      await read(null, h.clock.now);
      expect(h.relay.urls).toHaveLength(1);
      expect(h.relay.urls[0].includes('hyperliquid.xyz')).toBe(onHyperliquid);
      h.relay.restore();
    }
  });
});

describe('the formula guard on a relayed answer', () => {
  const slot = auctionSlotOf({ startTimeSeconds: SLOT_START_S, durationSeconds: DURATION_S, startGasHype: 1000, currentGasHype: null, endGasHype: null });

  it('dates the answer at the moment the request left, so a relay a second old is not read as a gap', async () => {
    // The relay's figure is for 1.2 s before the request left; the answer takes 800 ms to come back.
    const h = start({ relayAgeMs: 1_200, relayLatencyMs: 800 });
    await h.service.tick();
    const copy = stored(h);
    expect(copy.readAt).toBe(T0);
    const gap = checkAuctionFormula(slot, copy.state.currentGasHype, copy.readAt).gapHype as number;
    // Dated at the arrival the same answer would show the gap of 2 s of the fall (0.009 HYPE); dated at the send, 1.2 s (0.0054).
    const gapAtArrival = checkAuctionFormula(slot, copy.state.currentGasHype, T0 + 800).gapHype as number;
    expect(Math.abs(gap)).toBeLessThan(Math.abs(gapAtArrival));
    expect(Math.abs(gap)).toBeLessThan(HIP3_AUCTION_FORMULA_TOLERANCE_HYPE / 5);
    expect(auctionCurrentBlock({ copy, historyEnabled: true, now: T0 + MINUTE }).reasons).not.toContain(HIP3_REASON.AUCTION_FORMULA_GAP);
  });

  it('dates a Hyperliquid answer at its arrival, as before the relay', async () => {
    const h = start({ reply: { status: 500 } });
    await h.service.tick();
    expect(stored(h).readAt).toBe(T0 + 300);
  });

  it('still catches a relay that is far behind: an answer 20 s old trips the guard instead of being shown as exact', async () => {
    const h = start({ relayAgeMs: 20_000 });
    await h.service.tick();
    const block = auctionCurrentBlock({ copy: stored(h), historyEnabled: true, now: T0 + MINUTE });
    expect(block.reasons).toContain(HIP3_REASON.AUCTION_FORMULA_GAP);
    expect(block.status).toBe('partial');
  });
});

describe('the weight with the relay down (the degraded mode)', () => {
  it('is one Hyperliquid read every 2 minutes, 20 weight, never more than 20 in a minute, 10 a minute on average, with no retry in the call', async () => {
    const h = start({ reply: { status: 500 } });
    for (let minute = 0; minute < 60; minute += 1) {
      await h.service.tick();
      h.clock.now = T0 + (minute + 1) * MINUTE;
    }
    const perMinute = new Map<number, number>();
    for (const at of h.hl) perMinute.set(Math.floor((at - T0) / MINUTE), (perMinute.get(Math.floor((at - T0) / MINUTE)) ?? 0) + hyperliquidWeight('perpDeployAuctionStatus'));
    expect(Math.max(...perMinute.values())).toBe(20);
    expect(h.hl.length).toBeLessThanOrEqual(30);
    expect(h.hl.length * 20).toBeLessThanOrEqual(600);
  });

  it('reads Hyperliquid once, never retried: the default fallback is the one-attempt read', () => {
    const client = jest.requireActual('../../../src/clients/hyperliquid/perp/perp.reference.client') as typeof import('../../../src/clients/hyperliquid/perp/perp.reference.client');
    const postOnce = jest.spyOn(client.HyperliquidReferenceClient.prototype as unknown as { postOnce: () => Promise<unknown> }, 'postOnce').mockResolvedValue({});
    const post = jest.spyOn(client.HyperliquidReferenceClient.prototype, 'post').mockResolvedValue({});
    void client.HyperliquidReferenceClient.getInstance().perpDeployAuctionStatusOnce();
    expect(postOnce).toHaveBeenCalledWith('', { type: 'perpDeployAuctionStatus' });
    expect(post).not.toHaveBeenCalled();
  });
});

describe('what the answer says about its source', () => {
  it('is hypedexer for a relayed state and hyperliquid for one with no source (a fallback read, or a copy from before the relay)', async () => {
    const h = start();
    await h.service.tick();
    const relayed = stored(h);
    expect(auctionCurrentBlock({ copy: relayed, historyEnabled: true, now: T0 + MINUTE }).source).toEqual(['hypedexer']);
    const direct: AuctionCopy = { ...relayed };
    delete direct.source;
    expect(auctionCurrentBlock({ copy: direct, historyEnabled: true, now: T0 + MINUTE }).source).toEqual(['hyperliquid']);
  });
});

describe('the parser on the relayed recording of 2026-12-08', () => {
  it('reads the relay answer exactly as the Hyperliquid one: five keys, the same state', () => {
    const rec = (relayRecording as unknown as Record<string, { hyperliquid: unknown; relay: unknown }>).perpDeployAuctionStatus;
    expect(Object.keys(rec.relay as object)).toEqual(Object.keys(rec.hyperliquid as object));
    expect(parseAuctionState(rec.relay)).toEqual(parseAuctionState(rec.hyperliquid));
    expect(parseAuctionState(rec.relay)).not.toBeNull();
  });
});
