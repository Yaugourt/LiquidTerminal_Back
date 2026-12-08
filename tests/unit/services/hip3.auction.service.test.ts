/**
 * The deploy auction loop and the reader of its copy: what a pass reads and keeps, how often, what the weight gate
 * does, what a failure keeps, that the switches really stop their reads, that two looks never overlap, and what the
 * reader serves when Redis is down. Hyperliquid, the data indexer and Redis are fakes; nothing here calls an upstream.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import {
  HIP3_AUCTION_BOUNDARY_WINDOW_MS,
  HIP3_AUCTION_EVERY_MS,
  HIP3_AUCTION_HISTORY_CATCH_UP_MS,
  HIP3_AUCTION_HISTORY_LIMIT,
  HIP3_AUCTION_HISTORY_RETRY_MS,
  HIP3_AUCTION_HISTORY_SAFETY_MS,
  HIP3_AUCTION_KEY,
  HIP3_AUCTION_LOCK,
  HIP3_AUCTION_READ_MEMO_MS,
  HIP3_AUCTION_REDIS_TTL_S,
} from '../../../src/constants/hip3';
import { auctionCopySchema, type AuctionCopy } from '../../../src/contracts/hip3/auctions';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { auctionCurrentBlock } from '../../../src/services/hip3/hip3.auction';
import { Hip3AuctionReader } from '../../../src/services/hip3/hip3.auction.reader';
import { Hip3AuctionService, auctionReader, type AuctionReads } from '../../../src/services/hip3/hip3.auction.service';
import type { ReferenceLoopDeps } from '../../../src/services/perps/perps.reference.service';
import { REFERENCE_DEFERRED_RETRY_MS, REFERENCE_FAILED_RETRY_MS } from '../../../src/services/perps/perps.reference.service';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { hyperliquidWeight } from '../../../src/utils/hyperliquid-weight-meter';
import { RECORDED_HISTORY, RECORDED_STATE, RECORDED_STATE_AT, consistentAuctionCopy } from '../../fixtures/hip3/auction-inputs';

const SLOT_START_S = 1_796_536_800;
const SLOT_END_MS = (SLOT_START_S + 111_600) * 1000;
const T0 = RECORDED_STATE_AT;

/** Hyperliquid's answer for the recorded slot at `at`, `currentGas` worked out by the test's own arithmetic (the floor plus the fall still to come). */
function stateAt(at: number, slotStartS: number = SLOT_START_S, patch: Record<string, unknown> = {}): Record<string, unknown> {
  const end = (slotStartS + 111_600) * 1000;
  return { startTimeSeconds: slotStartS, durationSeconds: 111_600, startGas: '1000.0', currentGas: String(500 + (500 * (end - at)) / 111_600_000), endGas: null, ...patch };
}

interface Harness {
  service: Hip3AuctionService;
  clock: { now: number };
  store: Map<string, string>;
  sets: Array<{ key: string; ttl: number }>;
  locks: string[];
  deps: ReferenceLoopDeps;
  state: jest.Mock<Promise<unknown>, []>;
  history: jest.Mock<Promise<unknown>, [number]>;
  room: { open: boolean };
  historyOn: { on: boolean };
}

/** A loop with fake reads, a fake Redis, a fake lock, a weight gate and a clock the test moves. */
function harness(o: { state?: () => Promise<unknown>; history?: (limit: number) => Promise<unknown>; seed?: AuctionCopy } = {}): Harness {
  const clock = { now: T0 };
  const store = new Map<string, string>();
  if (o.seed) store.set(HIP3_AUCTION_KEY, JSON.stringify(o.seed));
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
  const state = jest.fn(o.state ?? (async () => stateAt(clock.now)));
  const history = jest.fn(o.history ?? (async () => RECORDED_HISTORY));
  const room = { open: true };
  const historyOn = { on: true };
  const reads: AuctionReads = { state, history };
  const service = new Hip3AuctionService(auctionReader(reads, { hasRoom: () => room.open, historyEnabled: () => historyOn.on, clock: () => clock.now }), deps);
  return { service, clock, store, sets, locks, deps, state, history, room, historyOn };
}

const stored = (h: Harness): AuctionCopy => auctionCopySchema.parse(JSON.parse(h.store.get(HIP3_AUCTION_KEY) as string));

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.HIP3_ENABLED;
});

describe('the weight of the read', () => {
  it("is Hyperliquid's documented 20, which is what the weight meter counts for this type", () => {
    expect(hyperliquidWeight('perpDeployAuctionStatus')).toBe(20);
  });

  it('is 10 a minute at the loop\'s cadence of two minutes', () => {
    expect(hyperliquidWeight('perpDeployAuctionStatus') / (HIP3_AUCTION_EVERY_MS / 60_000 + 0.5)).toBeCloseTo(10, 5);
  });
});

describe('the auction loop', () => {
  it('reads Hyperliquid and the data indexer once on a cold start, under a renewed lock, and keeps one copy in Redis for six hours', async () => {
    const h = harness();
    await h.service.tick();
    expect(h.state).toHaveBeenCalledTimes(1);
    expect(h.history).toHaveBeenCalledTimes(1);
    expect(h.history).toHaveBeenCalledWith(HIP3_AUCTION_HISTORY_LIMIT);
    expect(h.locks).toEqual([`${HIP3_AUCTION_LOCK}:true`]);
    expect(h.sets).toEqual([{ key: HIP3_AUCTION_KEY, ttl: HIP3_AUCTION_REDIS_TTL_S }]);
    expect(HIP3_AUCTION_REDIS_TTL_S).toBe(6 * 3600);
    const copy = stored(h);
    expect(copy.readAt).toBe(T0);
    expect(copy.state).toMatchObject({ startTimeSeconds: SLOT_START_S, durationSeconds: 111_600, startGasHype: 1000, endGasHype: null });
    expect(copy.history).toMatchObject({ readAt: T0, forSlotStart: SLOT_START_S, catchUps: 0, feedRows: 20, unreadRows: 0 });
    expect(copy.history?.rows).toHaveLength(20);
  });

  it('dates the copy when Hyperliquid answered, not when the pass began', async () => {
    const h = harness({
      state: async () => {
        h.clock.now += 400;
        return stateAt(h.clock.now);
      },
    });
    await h.service.tick();
    expect(stored(h).readAt).toBe(T0 + 400);
  });

  it('reads the state every two minutes exactly, at every second look of the timer, however late a pass began', async () => {
    const h = harness();
    for (let minute = 0; minute <= 10; minute += 1) {
      await h.service.tick();
      h.clock.now += 60_000 + 7; // a tick a few milliseconds late each time
    }
    // Looks at minutes 0 to 10: reads at 0, 2, 4, 6, 8 and 10.
    expect(h.state).toHaveBeenCalledTimes(6);
  });

  it('does nothing, with no lock and no read, while the copy is younger than the cadence', async () => {
    const h = harness();
    await h.service.tick();
    h.clock.now += HIP3_AUCTION_EVERY_MS - 1;
    await h.service.tick();
    expect(h.state).toHaveBeenCalledTimes(1);
    expect(h.locks).toHaveLength(1);
    h.clock.now += 1;
    await h.service.tick();
    expect(h.state).toHaveBeenCalledTimes(2);
  });

  it('takes the copy another instance wrote and reads nothing', async () => {
    const h = harness({ seed: consistentAuctionCopy(T0 - 30_000) });
    await h.service.tick();
    expect(h.state).not.toHaveBeenCalled();
    expect(h.history).not.toHaveBeenCalled();
    expect(h.locks).toEqual([]);
  });

  it('reads at every look for three minutes after the slot ends, then goes back to every two minutes', async () => {
    const seed = consistentAuctionCopy(SLOT_END_MS - 20_000);
    const h = harness({ seed, state: async () => stateAt(h.clock.now, SLOT_START_S, { endGas: null }) });
    // 30 s after the end the copy is 50 s old: not due on the normal cadence (90 s), due at the boundary (45 s).
    h.clock.now = SLOT_END_MS + 30_000;
    await h.service.tick();
    expect(h.state).toHaveBeenCalledTimes(1);
    // Past the window the cadence is the normal one again: a copy 50 s old is not read.
    h.clock.now = SLOT_END_MS + HIP3_AUCTION_BOUNDARY_WINDOW_MS + 60_000;
    const late = harness({ seed: consistentAuctionCopy(h.clock.now - 50_000) });
    late.clock.now = h.clock.now;
    await late.service.tick();
    expect(late.state).not.toHaveBeenCalled();
  });

  it('stops reading at every look as soon as the next slot is read', async () => {
    const next = SLOT_START_S + 111_600;
    const h = harness({ seed: consistentAuctionCopy(SLOT_END_MS - 20_000), state: async () => stateAt(h.clock.now, next) });
    h.clock.now = SLOT_END_MS + 30_000;
    await h.service.tick();
    expect(h.state).toHaveBeenCalledTimes(1);
    expect(stored(h).state.startTimeSeconds).toBe(next);
    h.clock.now += 60_000;
    await h.service.tick();
    expect(h.state).toHaveBeenCalledTimes(1);
  });

  describe('the weight gate', () => {
    it('defers the read while Hyperliquid has no room: no call, no write, tried again at the next look, never forced', async () => {
      const h = harness();
      h.room.open = false;
      await h.service.tick();
      expect(h.state).not.toHaveBeenCalled();
      expect(h.history).not.toHaveBeenCalled();
      expect(h.sets).toEqual([]);
      h.clock.now += REFERENCE_DEFERRED_RETRY_MS - 1;
      await h.service.tick();
      expect(h.state).not.toHaveBeenCalled();
      h.room.open = true;
      h.clock.now += 1;
      await h.service.tick();
      expect(h.state).toHaveBeenCalledTimes(1);
      expect(h.sets).toHaveLength(1);
    });

    it('does not warn about a deferred pass: it is not a failure', async () => {
      const h = harness();
      h.room.open = false;
      await h.service.tick();
      expect(logDeduplicator.warn).not.toHaveBeenCalled();
      expect(logDeduplicator.error).not.toHaveBeenCalled();
    });
  });

  describe('when Hyperliquid fails', () => {
    it('keeps the last copy, tries again after two minutes, warns once, and says when it works again', async () => {
      let failure: Error | null = new Error('hyperliquid unavailable');
      const h = harness({
        seed: consistentAuctionCopy(T0 - HIP3_AUCTION_EVERY_MS - 1),
        state: async () => {
          if (failure) throw failure;
          return stateAt(h.clock.now);
        },
      });
      const seeded = JSON.parse(h.store.get(HIP3_AUCTION_KEY) as string).readAt;
      await h.service.tick();
      expect(h.sets).toEqual([]);
      expect(JSON.parse(h.store.get(HIP3_AUCTION_KEY) as string).readAt).toBe(seeded);
      h.clock.now += 60_000;
      await h.service.tick();
      expect(h.state).toHaveBeenCalledTimes(1);
      h.clock.now += REFERENCE_FAILED_RETRY_MS;
      await h.service.tick();
      expect(h.state).toHaveBeenCalledTimes(2);
      expect(logDeduplicator.warn).toHaveBeenCalledTimes(1);
      failure = null;
      h.clock.now += REFERENCE_FAILED_RETRY_MS;
      await h.service.tick();
      expect(h.sets).toHaveLength(1);
      expect(logDeduplicator.info).toHaveBeenCalledWith('Perps reference: read again, the copy is renewed', { read: 'hip3 auction' });
    });

    it('serves the kept copy as `stale` once it is six minutes old, with its price at the read and the reason', async () => {
      const h = harness({
        seed: consistentAuctionCopy(T0 - HIP3_AUCTION_EVERY_MS - 1),
        state: async () => {
          throw new Error('down');
        },
      });
      await h.service.tick();
      const reader = new Hip3AuctionReader(async (key) => h.store.get(key) ?? null, () => h.clock.now);
      const copy = (await reader.get()) as AuctionCopy;
      const fresh = auctionCurrentBlock({ copy, historyEnabled: true, now: copy.readAt + 6 * 60_000 });
      const old = auctionCurrentBlock({ copy, historyEnabled: true, now: copy.readAt + 6 * 60_000 + 1 });
      expect(fresh.status).toBe('ok');
      expect(old).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.AUCTION_STALE] });
      expect(old.data?.priceAtReadHype).toBeCloseTo(fresh.data?.priceAtReadHype as number, 12);
    });

    it('never stores an answer that is not the recorded shape', async () => {
      for (const bad of [null, [], 'oops', {}, { startTimeSeconds: 'soon' }, { ...stateAt(T0), startGas: '0' }]) {
        const h = harness({ seed: consistentAuctionCopy(T0 - HIP3_AUCTION_EVERY_MS - 1), state: async () => bad });
        await h.service.tick();
        expect(h.sets).toEqual([]);
        expect(h.history).not.toHaveBeenCalled();
      }
    });
  });

  describe('the past auctions', () => {
    it('are read once with the state, not again while the slot is the same and the safety interval has not passed', async () => {
      const h = harness();
      for (let i = 0; i < 20; i += 1) {
        await h.service.tick();
        h.clock.now += 60_000;
      }
      expect(h.state.mock.calls.length).toBeGreaterThanOrEqual(10);
      expect(h.history).toHaveBeenCalledTimes(1);
      expect(stored(h).history?.readAt).toBe(T0);
    });

    it('are read again when a new slot begins, and the copy says for which slot', async () => {
      const next = SLOT_START_S + 111_600;
      let slot = SLOT_START_S;
      const h = harness({ state: async () => stateAt(h.clock.now, slot) });
      await h.service.tick();
      expect(h.history).toHaveBeenCalledTimes(1);
      slot = next;
      h.clock.now = SLOT_END_MS + 30_000;
      await h.service.tick();
      expect(h.history).toHaveBeenCalledTimes(2);
      expect(stored(h).history).toMatchObject({ forSlotStart: next, catchUps: 0, readAt: SLOT_END_MS + 30_000 });
    });

    it('are read again every six hours as a safety, and not a second before', async () => {
      const h = harness({ state: async () => stateAt(h.clock.now) });
      await h.service.tick();
      // A pass runs at every look this far on (the state is old), but the history is one millisecond short of its safety interval.
      h.clock.now += HIP3_AUCTION_HISTORY_SAFETY_MS - 1;
      await h.service.tick();
      expect(h.state).toHaveBeenCalledTimes(2);
      expect(h.history).toHaveBeenCalledTimes(1);
      h.clock.now += HIP3_AUCTION_EVERY_MS;
      await h.service.tick();
      expect(h.history).toHaveBeenCalledTimes(2);
    });

    it('are caught up with when the slot that just ended is not listed yet: every 15 minutes, 8 times, then left to the safety read', async () => {
      const next = SLOT_START_S + 111_600;
      // The data indexer lists nothing newer than the recorded slots: the slot that ended is never in its answer.
      const h = harness({ state: async () => stateAt(h.clock.now, next) });
      h.clock.now = SLOT_END_MS + 60_000;
      await h.service.tick();
      expect(h.history).toHaveBeenCalledTimes(1);
      for (let i = 1; i <= 8; i += 1) {
        // A pass runs, but the last read is one millisecond short of 15 minutes: nothing asked.
        h.clock.now += HIP3_AUCTION_HISTORY_CATCH_UP_MS - 1;
        await h.service.tick();
        expect(h.history).toHaveBeenCalledTimes(i);
        h.clock.now += HIP3_AUCTION_EVERY_MS;
        await h.service.tick();
        expect(h.history).toHaveBeenCalledTimes(i + 1);
      }
      expect(stored(h).history?.catchUps).toBe(8);
      h.clock.now += HIP3_AUCTION_HISTORY_CATCH_UP_MS * 2;
      await h.service.tick();
      expect(h.history).toHaveBeenCalledTimes(9);
    });

    it('are not caught up with when the data indexer lists the slot that just ended', async () => {
      const h = harness();
      await h.service.tick();
      h.clock.now += HIP3_AUCTION_HISTORY_CATCH_UP_MS * 2;
      await h.service.tick();
      expect(h.history).toHaveBeenCalledTimes(1);
    });

    it('keep the previous ones when the data indexer fails, without failing the pass, and are not asked again for ten minutes', async () => {
      let failing = false;
      const h = harness({
        history: async () => {
          if (failing) throw new Error('indexer down');
          return RECORDED_HISTORY;
        },
      });
      await h.service.tick();
      const firstHistory = stored(h).history;
      failing = true;
      h.clock.now += HIP3_AUCTION_HISTORY_SAFETY_MS;
      await h.service.tick();
      // The current auction was renewed, the history is the one read before.
      expect(stored(h).readAt).toBe(h.clock.now);
      expect(stored(h).history).toEqual(firstHistory);
      expect(h.history).toHaveBeenCalledTimes(2);
      expect(logDeduplicator.warn).toHaveBeenCalledTimes(1);
      h.clock.now += HIP3_AUCTION_HISTORY_RETRY_MS - 1;
      await h.service.tick();
      expect(h.history).toHaveBeenCalledTimes(2);
      failing = false;
      h.clock.now += HIP3_AUCTION_EVERY_MS;
      await h.service.tick();
      expect(h.history).toHaveBeenCalledTimes(3);
      expect(stored(h).history?.readAt).toBe(h.clock.now);
      expect(logDeduplicator.info).toHaveBeenCalledWith('HIP-3 auction: the past auctions are read again');
    });

    it('keep the previous ones when the answer is not a list or holds nothing readable', async () => {
      for (const bad of [{ data: [] }, [], [null, { status: 'closed' }]]) {
        const h = harness({ history: async () => bad });
        await h.service.tick();
        const first = stored(h);
        expect(first.history).toBeNull();
        expect(first.state.startTimeSeconds).toBe(SLOT_START_S);
      }
    });

    it('are not asked for at all when HIP3_AUCTION_HISTORY_ENABLED is off: the state is still read and the copy holds no history', async () => {
      const h = harness();
      h.historyOn.on = false;
      for (let i = 0; i < 8; i += 1) {
        await h.service.tick();
        h.clock.now += HIP3_AUCTION_EVERY_MS;
      }
      expect(h.state).toHaveBeenCalledTimes(8);
      expect(h.history).not.toHaveBeenCalled();
      expect(stored(h).history).toBeNull();
    });

    it('are dropped from the copy when the switch goes off, and read again when it comes back', async () => {
      const h = harness();
      await h.service.tick();
      expect(stored(h).history).not.toBeNull();
      h.historyOn.on = false;
      h.clock.now += HIP3_AUCTION_EVERY_MS;
      await h.service.tick();
      expect(stored(h).history).toBeNull();
      h.historyOn.on = true;
      h.clock.now += HIP3_AUCTION_EVERY_MS;
      await h.service.tick();
      expect(h.history).toHaveBeenCalledTimes(2);
      expect(stored(h).history).not.toBeNull();
    });
  });

  describe('what Hyperliquid answers when a slot is over', () => {
    it('logs the raw state once per slot when `endGas` is set, and stores it as read, so that the answer can be worked out from a real one', async () => {
      const h = harness({ state: async () => stateAt(h.clock.now, SLOT_START_S, { endGas: '640.5' }) });
      await h.service.tick();
      h.clock.now += HIP3_AUCTION_EVERY_MS;
      await h.service.tick();
      expect(h.state).toHaveBeenCalledTimes(2);
      expect(logDeduplicator.warn).toHaveBeenCalledTimes(1);
      expect(logDeduplicator.warn).toHaveBeenCalledWith(
        expect.stringContaining('raw answer kept for the record'),
        expect.objectContaining({ reason: 'slot over', raw: expect.stringContaining('"endGas":"640.5"') })
      );
      expect(stored(h).state.endGasHype).toBe(640.5);
    });

    it('logs it when the answer still describes a slot after its end, and when the rule and Hyperliquid disagree', async () => {
      const over = harness({ state: async () => stateAt(h0(), SLOT_START_S) });
      over.clock.now = SLOT_END_MS + 10_000;
      function h0(): number {
        return SLOT_END_MS - 1_000;
      }
      await over.service.tick();
      expect(logDeduplicator.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ reason: 'slot over' }));
      jest.clearAllMocks();
      const gap = harness({ state: async () => stateAt(gap.clock.now, SLOT_START_S, { currentGas: '700.0' }) });
      await gap.service.tick();
      expect(logDeduplicator.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ reason: 'formula gap' }));
    });

    it('logs nothing for an ordinary open slot', async () => {
      const h = harness();
      await h.service.tick();
      expect(logDeduplicator.warn).not.toHaveBeenCalled();
    });
  });

  it('never has two passes in flight: a look that comes while one runs reads nothing', async () => {
    let release: () => void = () => undefined;
    const h = harness({
      state: () =>
        new Promise((resolve) => {
          release = () => resolve(stateAt(T0));
        }),
    });
    const first = h.service.tick();
    await new Promise((resolve) => setImmediate(resolve));
    await h.service.tick();
    await h.service.tick();
    expect(h.state).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(h.sets).toHaveLength(1);
  });

  describe('the switch of the section', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('HIP3_ENABLED=false starts nothing: no tick, no Redis read, no lock, no read of Hyperliquid or the data indexer, however long it waits', async () => {
      process.env.HIP3_ENABLED = 'false';
      const h = harness();
      h.service.startPolling();
      await jest.advanceTimersByTimeAsync(30 * 60_000);
      expect(h.state).not.toHaveBeenCalled();
      expect(h.history).not.toHaveBeenCalled();
      expect(h.deps.store.get).not.toHaveBeenCalled();
      expect(h.deps.store.set).not.toHaveBeenCalled();
      expect(h.locks).toEqual([]);
      expect(logDeduplicator.info).toHaveBeenCalledWith('HIP-3 auction read disabled (HIP3_ENABLED=false)');
    });

    it('on, it reads at once, then looks every minute and reads only when the copy is due', async () => {
      const h = harness();
      h.service.startPolling();
      await jest.advanceTimersByTimeAsync(0);
      expect(h.state).toHaveBeenCalledTimes(1);
      h.clock.now += HIP3_AUCTION_EVERY_MS;
      await jest.advanceTimersByTimeAsync(60_000);
      expect(h.state).toHaveBeenCalledTimes(2);
      h.service.stopPolling();
      h.clock.now += HIP3_AUCTION_EVERY_MS;
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(h.state).toHaveBeenCalledTimes(2);
    });
  });
});

describe('the read of the loop', () => {
  it('keeps the recorded answer as a copy: the state of 02:17:20 and the 20 slots of the history', async () => {
    const reads: AuctionReads = { state: async () => RECORDED_STATE, history: async () => RECORDED_HISTORY };
    const copy = await auctionReader(reads, { hasRoom: () => true, historyEnabled: () => true, clock: () => T0 })(null, T0);
    expect(auctionCopySchema.parse(copy)).toEqual(copy);
    expect(copy.state.currentGasHype).toBeCloseTo(672.759189, 6);
    expect(copy.history?.rows).toHaveLength(20);
  });

  it('asks for nothing while the weight has no room', async () => {
    const reads: AuctionReads = { state: jest.fn(), history: jest.fn() };
    await expect(auctionReader(reads, { hasRoom: () => false, historyEnabled: () => true, clock: () => T0 })(null, T0)).rejects.toThrow('deferred');
    expect(reads.state).not.toHaveBeenCalled();
    expect(reads.history).not.toHaveBeenCalled();
  });
});

describe('the reader of the copy', () => {
  const copyJson = JSON.stringify(consistentAuctionCopy(T0));

  it('reads Redis at most every 15 seconds, whoever asks, and shares the read of callers that come together', async () => {
    let now = T0;
    const store = jest.fn(async () => copyJson);
    const reader = new Hip3AuctionReader(store, () => now);
    await Promise.all([reader.get(), reader.get(), reader.get()]);
    expect(store).toHaveBeenCalledTimes(1);
    now += HIP3_AUCTION_READ_MEMO_MS - 1;
    await reader.get();
    expect(store).toHaveBeenCalledTimes(1);
    now += 1;
    await reader.get();
    expect(store).toHaveBeenCalledTimes(2);
    expect(store).toHaveBeenCalledWith(HIP3_AUCTION_KEY);
  });

  it('gives null with no copy, and picks it up within the memo once the loop has written it', async () => {
    let now = T0;
    let raw: string | null = null;
    const reader = new Hip3AuctionReader(async () => raw, () => now);
    expect(await reader.get()).toBeNull();
    raw = copyJson;
    expect(await reader.get()).toBeNull();
    now += HIP3_AUCTION_READ_MEMO_MS;
    expect((await reader.get())?.readAt).toBe(T0);
  });

  it('keeps serving the copy it holds while Redis cannot be read, until the copy would have left Redis, then gives null', async () => {
    let now = T0 + 60_000;
    let failing = false;
    const reader = new Hip3AuctionReader(async () => {
      if (failing) throw new Error('redis down');
      return copyJson;
    }, () => now);
    expect((await reader.get())?.readAt).toBe(T0);
    failing = true;
    now += HIP3_AUCTION_READ_MEMO_MS;
    expect((await reader.get())?.readAt).toBe(T0);
    now = T0 + HIP3_AUCTION_REDIS_TTL_S * 1000 + 1;
    expect(await reader.get()).toBeNull();
  });

  it('ignores a copy that is not what this version writes, with a warning', async () => {
    for (const raw of ['{"readAt":1}', 'not json', '[]']) {
      const reader = new Hip3AuctionReader(async () => raw, () => T0);
      expect(await reader.get()).toBeNull();
    }
    expect(logDeduplicator.warn).toHaveBeenCalledTimes(3);
  });
});

describe('the Hyperliquid read and the history switch', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.HIP3_AUCTION_HISTORY_ENABLED;
  });

  it('asks Hyperliquid for exactly `{ type: "perpDeployAuctionStatus" }` on the info endpoint, nothing else', async () => {
    const { BaseApiService } = await import('../../../src/core/base.api.service');
    const post = jest.spyOn(BaseApiService.prototype, 'post').mockResolvedValue(RECORDED_STATE);
    const { HyperliquidReferenceClient } = await import('../../../src/clients/hyperliquid/perp/perp.reference.client');
    expect(await new HyperliquidReferenceClient().perpDeployAuctionStatus()).toBe(RECORDED_STATE);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('', { type: 'perpDeployAuctionStatus' });
  });

  it('has the history switch on unless it is set to `false`', async () => {
    const { hip3AuctionHistoryEnabled } = await import('../../../src/services/hip3/hip3.switches');
    expect(hip3AuctionHistoryEnabled()).toBe(true);
    process.env.HIP3_AUCTION_HISTORY_ENABLED = 'false';
    expect(hip3AuctionHistoryEnabled()).toBe(false);
    process.env.HIP3_AUCTION_HISTORY_ENABLED = 'true';
    expect(hip3AuctionHistoryEnabled()).toBe(true);
  });
});
