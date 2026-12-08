/**
 * The closed-trades loop of the market page, on a fake clock: off means no call at all (a spy on everything it could
 * touch), reads are spread (one at a time, a second apart, six a pass), a restart replays nothing that is not due,
 * a failure keeps the last summary and backs off, and the block says what the copy's age says.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import closedAll from '../../fixtures/perps/order-flow-closed-all-2026-12-06.json';
import {
  MARKET_CLOSED_CALL_SPACING_MS,
  MARKET_CLOSED_EVERY_MS,
  MARKET_CLOSED_FAILED_RETRY_MS,
  MARKET_CLOSED_MAX_CONSECUTIVE_FAILURES,
  MARKET_CLOSED_MAX_PER_PASS,
  MARKET_CLOSED_STALE_AFTER_MS,
} from '../../../src/constants/perps.market';
import type { MarketClosedCopy } from '../../../src/contracts/perps/market';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { marketClosedSummary, nextDueMarket } from '../../../src/services/perps/perps.market-closed';
import { MarketClosedLoop, PerpsMarketClosedService, marketsOf, type MarketClosedDeps, type MarketClosedStore } from '../../../src/services/perps/perps.market-closed.service';
import { closedBlock } from '../../../src/services/perps/perps.market';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { handSnapshot, market } from '../../fixtures/perps/oi-inputs';

const START = Date.UTC(2026, 11, 9, 10, 0, 5);
const MIN = 60_000;

class Clock {
  public t = START;
  public now = (): number => this.t;
  public sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

class FakeStore implements MarketClosedStore {
  public copies = new Map<string, MarketClosedCopy>();
  public readManyCalls = 0;
  public async readMany(ids: readonly string[]) {
    this.readManyCalls++;
    return new Map(ids.flatMap((id) => (this.copies.has(id) ? [[id, this.copies.get(id) as MarketClosedCopy] as const] : [])));
  }
  public async read(id: string) {
    return this.copies.get(id) ?? null;
  }
  public async write(copy: MarketClosedCopy) {
    this.copies.set(copy.market, copy);
  }
}

/** n native markets and one HIP-3 market (a snapshot is whole only with both), volumes descending with the list. */
async function snapshotOf(natives: number): Promise<PerpsSnapshot> {
  const ids = Array.from({ length: natives }, (_, i) => `N${String(i).padStart(2, '0')}`);
  return handSnapshot([...ids, 'xyz:SP500'].map((id, index) => market(id, { v: 1_000_000_000 - index * 1_000_000 })));
}

interface Rig {
  clock: Clock;
  store: FakeStore;
  calls: Array<{ market: string; at: number }>;
  deps: MarketClosedDeps;
  locks: number;
  enabled: { on: boolean };
  failing: Set<string>;
  snapshots: { gets: number };
}

async function rig(natives: number, options: { store?: FakeStore; clock?: Clock; enabled?: boolean } = {}): Promise<Rig> {
  const clock = options.clock ?? new Clock();
  const store = options.store ?? new FakeStore();
  const snapshot = await snapshotOf(natives);
  const state: Rig = { clock, store, calls: [], deps: undefined as unknown as MarketClosedDeps, locks: 0, enabled: { on: options.enabled ?? true }, failing: new Set(), snapshots: { gets: 0 } };
  state.deps = {
    snapshots: { get: async () => { state.snapshots.gets++; return snapshot; } },
    store,
    summary: async (id) => {
      state.calls.push({ market: id, at: clock.now() });
      if (state.failing.has(id)) throw new Error('provider down');
      return closedAll;
    },
    lock: async (_key, _ttl, run) => {
      state.locks++;
      await run();
      return true;
    },
    sleep: clock.sleep,
    now: clock.now,
    enabled: () => state.enabled.on,
  };
  return state;
}

describe('off (the default)', () => {
  it('makes no call and touches nothing: no snapshot read, no lock, no Redis, whatever the number of ticks', async () => {
    const r = await rig(10, { enabled: false });
    const loop = new MarketClosedLoop(r.deps);
    const spies = { summary: jest.spyOn(r.deps, 'summary'), lock: jest.spyOn(r.deps, 'lock'), readMany: jest.spyOn(r.store, 'readMany'), write: jest.spyOn(r.store, 'write') };
    for (let i = 0; i < 50; i++) {
      await loop.tick();
      r.clock.t += MIN;
    }
    expect(spies.summary).not.toHaveBeenCalled();
    expect(spies.lock).not.toHaveBeenCalled();
    expect(spies.readMany).not.toHaveBeenCalled();
    expect(spies.write).not.toHaveBeenCalled();
    expect(r.snapshots.gets).toBe(0);
  });

  describe('the service', () => {
    const saved = { page: process.env.PERPS_MARKET_PAGE_ENABLED, closed: process.env.PERPS_MARKET_CLOSED_ENABLED };
    afterEach(() => {
      for (const [key, value] of [['PERPS_MARKET_PAGE_ENABLED', saved.page], ['PERPS_MARKET_CLOSED_ENABLED', saved.closed]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    it.each([[undefined], ['false'], ['1'], ['yes']])('does not start with PERPS_MARKET_CLOSED_ENABLED=%s (only true turns it on)', async (value) => {
      if (value === undefined) delete process.env.PERPS_MARKET_CLOSED_ENABLED;
      else process.env.PERPS_MARKET_CLOSED_ENABLED = value;
      const r = await rig(3);
      const get = jest.spyOn(r.deps.snapshots, 'get');
      const service = new PerpsMarketClosedService(r.deps);
      service.startPolling();
      await Promise.resolve();
      service.stopPolling();
      expect(get).not.toHaveBeenCalled();
      expect(r.calls).toHaveLength(0);
    });

    it('starts with PERPS_MARKET_CLOSED_ENABLED=true, and not with the page switched off', async () => {
      process.env.PERPS_MARKET_CLOSED_ENABLED = 'true';
      process.env.PERPS_MARKET_PAGE_ENABLED = 'false';
      const r = await rig(3);
      const get = jest.spyOn(r.deps.snapshots, 'get');
      const off = new PerpsMarketClosedService(r.deps);
      off.startPolling();
      await Promise.resolve();
      off.stop?.();
      expect(get).not.toHaveBeenCalled();
      delete process.env.PERPS_MARKET_PAGE_ENABLED;
      const on = new PerpsMarketClosedService(r.deps);
      on.startPolling();
      await new Promise((resolve) => setImmediate(resolve));
      on.stopPolling();
      expect(get).toHaveBeenCalled();
    });
  });
});

describe('a pass', () => {
  it('reads at most six markets, one at a time, a second apart, the busiest first, and keeps each', async () => {
    const r = await rig(20);
    const loop = new MarketClosedLoop(r.deps);
    await loop.tick();
    expect(r.calls).toHaveLength(MARKET_CLOSED_MAX_PER_PASS);
    expect(r.calls.map((call) => call.market)).toEqual(['N00', 'N01', 'N02', 'N03', 'N04', 'N05']);
    const gaps = r.calls.slice(1).map((call, i) => call.at - r.calls[i].at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(MARKET_CLOSED_CALL_SPACING_MS);
    expect(r.store.copies.size).toBe(MARKET_CLOSED_MAX_PER_PASS);
    const copy = r.store.copies.get('N00') as MarketClosedCopy;
    expect(copy.summary.totalTrades).toBe(140_487_510);
    expect('topCoins' in copy.summary).toBe(false);
  });

  it('spreads a cold start: the next ticks take the next markets, and every market is read once, never twice, in the period', async () => {
    const r = await rig(20);
    const loop = new MarketClosedLoop(r.deps);
    for (let i = 0; i < 6; i++) {
      await loop.tick();
      r.clock.t += MIN;
    }
    // 21 markets, six a pass: four passes read them all, the next ones find nothing due.
    expect(r.calls).toHaveLength(21);
    expect(new Set(r.calls.map((call) => call.market)).size).toBe(21);
    const locksAfter = r.locks;
    await loop.tick();
    expect(r.locks).toBe(locksAfter);
  });

  it('reads a market again once the period has passed since its read, not before', async () => {
    const r = await rig(2);
    const loop = new MarketClosedLoop(r.deps);
    await loop.tick();
    expect(r.calls).toHaveLength(3);
    r.clock.t += MARKET_CLOSED_EVERY_MS - 30_000;
    await loop.tick();
    expect(r.calls).toHaveLength(3);
    r.clock.t += 60_000;
    await loop.tick();
    expect(r.calls.length).toBeGreaterThan(3);
  });

  it('a restart replays nothing that is not due: the kept summaries are read first', async () => {
    const first = await rig(5);
    await new MarketClosedLoop(first.deps).tick();
    expect(first.calls).toHaveLength(6);
    const second = await rig(5, { store: first.store, clock: first.clock });
    first.clock.t += 5 * MIN;
    await new MarketClosedLoop(second.deps).tick();
    expect(second.calls).toHaveLength(0);
  });

  it('two instances: the one that cannot take the lock reads nothing', async () => {
    const r = await rig(5);
    r.deps.lock = async () => false;
    await new MarketClosedLoop(r.deps).tick();
    expect(r.calls).toHaveLength(0);
  });

  it('stops where it is when it is switched off in the middle of a pass', async () => {
    const r = await rig(10);
    const sleep = r.deps.sleep;
    let slept = 0;
    r.deps.sleep = async (ms) => {
      await sleep(ms);
      if (++slept === 2) r.enabled.on = false;
    };
    await new MarketClosedLoop(r.deps).tick();
    expect(r.calls.length).toBeLessThanOrEqual(2);
  });
});

describe('failures', () => {
  it('keeps the last summary of a market that fails, leaves it alone ten minutes, and ends a pass after three failures in a row', async () => {
    const r = await rig(5);
    const loop = new MarketClosedLoop(r.deps);
    await loop.tick();
    expect(r.calls).toHaveLength(6);
    const kept = r.store.copies.get('N00') as MarketClosedCopy;
    r.clock.t += MARKET_CLOSED_EVERY_MS + MIN;
    for (const id of ['N00', 'N01', 'N02', 'N03']) r.failing.add(id);
    r.calls.length = 0;
    await loop.tick();
    // N00, N01, N02 fail in a row: the pass ends there, N03 is not tried.
    expect(r.calls.map((call) => call.market)).toEqual(['N00', 'N01', 'N02'].slice(0, MARKET_CLOSED_MAX_CONSECUTIVE_FAILURES));
    expect(r.store.copies.get('N00')).toEqual(kept);
    // Five minutes later the failed ones are still left alone: the markets never failed come first (N03 was never tried).
    r.calls.length = 0;
    r.clock.t += 5 * MIN;
    await loop.tick();
    expect(r.calls.map((call) => call.market)).toEqual(['N03', 'N04', 'xyz:SP500']);
    // Past the ten minutes they are tried again.
    r.calls.length = 0;
    r.clock.t += MARKET_CLOSED_FAILED_RETRY_MS;
    await loop.tick();
    expect(r.calls.map((call) => call.market)).toEqual(['N00', 'N01', 'N02']);
  });

  it('a summary that is not usable is a failure, and keeps the last one', async () => {
    const r = await rig(1);
    const loop = new MarketClosedLoop(r.deps);
    await loop.tick();
    const kept = r.store.copies.get('N00') as MarketClosedCopy;
    r.clock.t += MARKET_CLOSED_EVERY_MS + MIN;
    r.deps.summary = async () => ({ success: true, data: { nothing: 1 } });
    await loop.tick();
    expect(r.store.copies.get('N00')).toEqual(kept);
  });

  it('a copy left unread by a long failure turns stale in the block, with its own read time', async () => {
    const r = await rig(1);
    await new MarketClosedLoop(r.deps).tick();
    const copy = r.store.copies.get('N00') as MarketClosedCopy;
    const fresh = closedBlock(copy, true, copy.readAt + MARKET_CLOSED_EVERY_MS);
    expect([fresh.status, fresh.readAt, fresh.reasons]).toEqual(['ok', copy.readAt, []]);
    const old = closedBlock(copy, true, copy.readAt + MARKET_CLOSED_STALE_AFTER_MS + 1);
    expect([old.status, old.readAt, old.reasons]).toEqual(['stale', copy.readAt, [PERPS_REASON.MARKET_CLOSED_STALE]]);
    expect(old.data?.summary.totalTrades).toBe(140_487_510);
  });
});

describe('the pure parts', () => {
  it('picks the longest unread market, skips the ones backing off, and a market never read comes first', () => {
    const readAt = new Map([['A', START - 3 * MARKET_CLOSED_EVERY_MS], ['B', START - 2 * MARKET_CLOSED_EVERY_MS], ['C', START - 10 * MIN]]);
    const base = { markets: ['A', 'B', 'C', 'D'], readAt, failedUntil: new Map<string, number>(), now: START };
    expect(nextDueMarket(base)).toBe('D');
    expect(nextDueMarket({ ...base, markets: ['A', 'B', 'C'] })).toBe('A');
    expect(nextDueMarket({ ...base, markets: ['A', 'B', 'C'], failedUntil: new Map([['A', START + 1]]) })).toBe('B');
    expect(nextDueMarket({ ...base, markets: ['C'] })).toBeNull();
  });

  it('works out the summary of a market from the provider answer, and refuses one with no count or no result', () => {
    const summary = marketClosedSummary(closedAll);
    expect(summary).toMatchObject({ totalTrades: 140_487_510, long: { count: 76_603_149 }, short: { count: 63_884_369 } });
    expect(summary?.longShare).toBeCloseTo(76_603_149 / 140_487_510, 6);
    // 12.3 billion seconds is not the duration of a closed trade.
    expect(summary?.avgDurationS).toBeNull();
    expect(marketClosedSummary({ data: { total_trades: 3 } })).toBeNull();
    expect(marketClosedSummary(null)).toBeNull();
  });

  it('orders the markets by volume, largest first', async () => {
    const snapshot = await snapshotOf(3);
    expect(marketsOf(snapshot)).toEqual(['N00', 'N01', 'N02', 'xyz:SP500']);
  });

  it('the block says why there is no copy: the switch is off, or the market has not had its turn', () => {
    expect(closedBlock(null, false, START)).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.MARKET_CLOSED_OFF] });
    expect(closedBlock(null, true, START)).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.MARKET_CLOSED_NO_COPY] });
  });
});
