/**
 * The books loop of the Liquidity tab, on a fake clock and the recorded books of 2026-12-07: calls one at a time and
 * a second apart, no call once the weight gate is closed, a pass that never overlaps another, a restart that replays
 * nothing that is not due, the hourly pass switched off alone, and what is written to the hourly table.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: { getInstance: () => ({ getUniverse: () => { throw new Error('the default source must not be used'); } }) },
  HIP3_LIVE_MAX_AGE_MS: 100_000,
}));

import fixture from '../../fixtures/perps/liquidity-books-2026-12-07.json';
import {
  LIQUIDITY_CALL_SPACING_MS,
  LIQUIDITY_FAILED_RETRY_MS,
  LIQUIDITY_MAX_CONSECUTIVE_FAILURES,
  LIQUIDITY_MAX_MARKETS_PER_PASS,
  LIQUIDITY_REST_PERIOD_MS,
  LIQUIDITY_TIER_A_PERIOD_MS,
} from '../../../src/constants/perps.liquidity';
import type { LiquidityBookGrain, LiquidityBookRow, LiquidityTierList } from '../../../src/contracts/perps/liquidity';
import { LiquidityBooksLoop, PerpsLiquidityService, type LiquidityLoopDeps } from '../../../src/services/perps/perps.liquidity.service';
import type { LiquidityStore } from '../../../src/services/perps/perps.liquidity.store';
import type { HourSample } from '../../../src/services/perps/perps.liquidity';
import { HOUR_MS, handSnapshot, market, type PerpsSnapshot } from '../../fixtures/perps/oi-inputs';

const MIN = 60_000;
const raw = fixture.books as unknown as Record<string, unknown>;
/** The recorded markets: 8 largest by volume are the order-cost markets (tier A), the rest wait for the hour. */
const RECORDED = [...new Set((fixture.calls as Array<{ coin: string }>).map((call) => call.coin))];
const RECORDED_NAME: Record<LiquidityBookGrain, string> = { default: 'fine', s5m2: 's5m2', s5m5: 's5m5', s4: 's4', s3: 's3' };
const START = Date.UTC(2026, 11, 8, 10, 0, 5);
/** A book that reaches every band on both sides with one call, for the markets that are not recorded. */
const THIN = { coin: 'x', time: 1, levels: [[{ px: '99.99', sz: '10', n: 1 }, { px: '99', sz: '20', n: 1 }], [{ px: '100.01', sz: '5', n: 1 }, { px: '101', sz: '25', n: 1 }]] };
/** The ids of `n` markets that are not recorded. */
const fillers = (n: number, prefix = 'Z'): string[] => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(2, '0')}`);
/** 56 markets in order of volume: the 21 recorded and 35 others. Tier A is the first 48, the last 8 are read once an hour. */
const MANY = [...RECORDED, ...fillers(35)];

class Clock {
  public t = START;
  public now = (): number => this.t;
  /** A sleep that advances the clock, so a pass takes the time it would take. */
  public sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

class FakeStore implements LiquidityStore {
  public tier: LiquidityTierList | null = null;
  public rows = new Map<string, LiquidityBookRow>();
  public tierWrites = 0;
  public async readTier() { return this.tier; }
  public async writeTier(list: LiquidityTierList) { this.tier = list; this.tierWrites++; }
  public async readRows(ids: readonly string[]) { return new Map(ids.flatMap((id) => (this.rows.has(id) ? [[id, this.rows.get(id) as LiquidityBookRow] as const] : []))); }
  public async writeRow(row: LiquidityBookRow) { this.rows.set(row.id, row); }
}

async function snapshotOf(ids: string[]): Promise<PerpsSnapshot> {
  // Volumes descend with the list, so the first eight ids are the order-cost markets and tier A.
  return handSnapshot(ids.map((id, index) => market(id, { v: 1_000_000_000 - index * 1_000_000, oi: 500_000_000 - index * 1_000_000 })));
}

interface Rig {
  clock: Clock;
  store: FakeStore;
  calls: Array<{ coin: string; grain: LiquidityBookGrain; at: number }>;
  writes: HourSample[][];
  inFlightMax: () => number;
  room: { open: boolean; limit: number };
  deps: LiquidityLoopDeps;
  snapshot: PerpsSnapshot;
  lockRuns: number;
}

async function rig(options: { ids?: string[]; restOn?: boolean; answer?: (coin: string, grain: LiquidityBookGrain) => unknown; store?: FakeStore; clock?: Clock; lock?: LiquidityLoopDeps['lock'] } = {}): Promise<Rig> {
  const clock = options.clock ?? new Clock();
  const store = options.store ?? new FakeStore();
  const snapshot = await snapshotOf(options.ids ?? RECORDED);
  const state: Rig = {
    clock, store, calls: [], writes: [], snapshot, lockRuns: 0,
    room: { open: true, limit: Number.POSITIVE_INFINITY },
    inFlightMax: () => maxInFlight,
    deps: undefined as unknown as LiquidityLoopDeps,
  };
  let inFlight = 0;
  let maxInFlight = 0;
  const answer = options.answer ?? ((coin: string, grain: LiquidityBookGrain) => raw[`${coin.replace(':', '__')}__${RECORDED_NAME[grain]}`] ?? THIN);
  state.deps = {
    snapshots: { get: async () => snapshot },
    store,
    repository: { upsertBooks: async (samples) => { state.writes.push([...samples]); return samples.length; } },
    book: async (coin, grain) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      state.calls.push({ coin, grain, at: clock.now() });
      try {
        await Promise.resolve();
        const value = answer(coin, grain);
        if (value instanceof Error) throw value;
        return value;
      } finally {
        inFlight--;
      }
    },
    hasRoom: () => state.room.open && state.calls.length < state.room.limit,
    lock: options.lock ?? (async (_key, _ttl, run) => { state.lockRuns++; await run(); return true; }),
    sleep: clock.sleep,
    now: clock.now,
    restOn: () => options.restOn ?? true,
  };
  return state;
}

describe('a pass over the recorded markets', () => {
  it('makes its calls one at a time, never closer than the spacing, 1 to 3 a market', async () => {
    const r = await rig();
    const loop = new LiquidityBooksLoop(r.deps);
    await loop.tick();
    expect(r.inFlightMax()).toBe(1);
    expect(r.calls.length).toBeGreaterThan(RECORDED.length);
    const gaps = r.calls.slice(1).map((call, i) => call.at - r.calls[i].at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(LIQUIDITY_CALL_SPACING_MS);
    // The grains asked for are the ones the recorded pass asked for: 57 calls for the 21 markets.
    expect(r.calls).toHaveLength(57);
    expect(r.store.rows.size).toBe(RECORDED.length);
    for (const row of r.store.rows.values()) expect(row.calls).toBeGreaterThanOrEqual(1);
    expect(Math.max(...[...r.store.rows.values()].map((row) => row.calls))).toBeLessThanOrEqual(3);
  });

  it('keeps the spacing across two passes: a pass that starts right after another waits for what is left of the second', async () => {
    const r = await rig({ ids: ['BTC', 'ETH'] });
    r.room.limit = 2;
    const loop = new LiquidityBooksLoop(r.deps);
    await loop.tick();
    expect(r.calls).toHaveLength(2);
    // The gate opens at once and the next tick comes right away, with no time passed.
    r.room.limit = Number.POSITIVE_INFINITY;
    await loop.tick();
    const gaps = r.calls.slice(1).map((call, i) => call.at - r.calls[i].at);
    expect(r.calls.length).toBeGreaterThan(2);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(LIQUIDITY_CALL_SPACING_MS);
  });

  it('reads tier A before the other markets and gives each market the right tier', async () => {
    const r = await rig({ ids: MANY });
    await new LiquidityBooksLoop(r.deps).tick();
    const order = [...new Set(r.calls.map((call) => call.coin))];
    expect(order).toHaveLength(56);
    expect(order.slice(0, 48).every((id) => r.store.rows.get(id)?.tier === 'A')).toBe(true);
    expect(order.slice(48).every((id) => r.store.rows.get(id)?.tier === 'rest')).toBe(true);
    expect(r.store.tier?.ids).toEqual(MANY.slice(0, 48));
  });

  it('reads no more than 60 markets in one pass, then lets go of the lock and resumes at the next tick', async () => {
    const ids = Array.from({ length: 90 }, (_, i) => `M${String(i).padStart(2, '0')}`);
    const r = await rig({ ids, answer: () => THIN });
    const loop = new LiquidityBooksLoop(r.deps);
    await loop.tick();
    expect(r.store.rows.size).toBe(LIQUIDITY_MAX_MARKETS_PER_PASS);
    expect(r.lockRuns).toBe(1);
    await loop.tick();
    expect(r.store.rows.size).toBe(90);
    expect(r.lockRuns).toBe(2);
    expect(r.calls).toHaveLength(90);
  });
});

describe('the weight gate', () => {
  it('stops a pass at the first call the gate refuses: zero further call, the market in hand is not stored, the next tick resumes it', async () => {
    const r = await rig();
    r.room.limit = 7;
    const loop = new LiquidityBooksLoop(r.deps);
    await loop.tick();
    expect(r.calls).toHaveLength(7);
    // Time passes, the gate stays shut: nothing is called, however many ticks come.
    for (let i = 0; i < 5; i++) {
      r.clock.t += 15_000;
      await loop.tick();
    }
    expect(r.calls).toHaveLength(7);
    // The market whose calls were cut is not stored half read: every stored row has all the calls it needs.
    const storedCalls = [...r.store.rows.values()].reduce((sum, row) => sum + row.calls, 0);
    expect(storedCalls).toBeLessThan(7);
    expect(r.store.rows.size).toBeGreaterThan(0);
    const stored = r.store.rows.size;
    r.room.limit = Number.POSITIVE_INFINITY;
    r.clock.t += 15_000;
    await loop.tick();
    expect(r.store.rows.size).toBe(RECORDED.length);
    expect(r.store.rows.size).toBeGreaterThan(stored);
    // The cut market is read again from its first call, the stored ones are not read again: 57 calls plus the ones that were wasted.
    expect(r.calls.length).toBe(7 + 57 - storedCalls);
  });

  it('makes no call at all while the gate is shut at the start', async () => {
    const r = await rig();
    r.room.open = false;
    const loop = new LiquidityBooksLoop(r.deps);
    await loop.tick();
    await loop.tick();
    expect(r.calls).toHaveLength(0);
    expect(r.store.rows.size).toBe(0);
  });

  it('looks at the gate before every call, not once per market', async () => {
    const r = await rig({ ids: ['BTC'] });
    const seen: number[] = [];
    const real = r.deps.hasRoom;
    r.deps.hasRoom = () => {
      seen.push(r.calls.length);
      return real();
    };
    await new LiquidityBooksLoop(r.deps).tick();
    expect(r.calls).toHaveLength(3);
    expect(seen.filter((n, i) => seen.indexOf(n) === i).length).toBeGreaterThanOrEqual(3);
  });
});

describe('no overlap, no replay', () => {
  it('never starts a second pass while one runs, in this process or through the lock', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const r = await rig({ ids: ['BTC'] });
    const slowBook = r.deps.book;
    let first = true;
    r.deps.book = async (coin, grain) => {
      if (first) { first = false; await held; }
      return slowBook(coin, grain);
    };
    const loop = new LiquidityBooksLoop(r.deps);
    const one = loop.tick();
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    await loop.tick();
    await loop.tick();
    expect(r.lockRuns).toBe(1);
    release();
    await one;
    expect(r.lockRuns).toBe(1);
  });

  it('does not run when another instance holds the lock', async () => {
    const r = await rig({ lock: async () => false });
    await new LiquidityBooksLoop(r.deps).tick();
    expect(r.calls).toHaveLength(0);
  });

  it('does not replay after a restart: a new process finds the kept rows and calls nothing until a market is due', async () => {
    const first = await rig({ ids: MANY });
    await new LiquidityBooksLoop(first.deps).tick();
    await new LiquidityBooksLoop(first.deps).tick();
    expect(first.store.rows.size).toBe(56);
    const restarted = await rig({ ids: MANY, store: first.store, clock: first.clock });
    restarted.clock.t += 2 * MIN;
    const loop = new LiquidityBooksLoop(restarted.deps);
    await loop.tick();
    await loop.tick();
    expect(restarted.calls).toHaveLength(0);
    // Past the 5 minutes of tier A, only tier A is due again.
    restarted.clock.t += LIQUIDITY_TIER_A_PERIOD_MS;
    await loop.tick();
    await loop.tick();
    expect(new Set(restarted.calls.map((call) => call.coin)).size).toBe(48);
  });

  it('reads the other markets again once their hour has passed', async () => {
    const r = await rig({ ids: MANY });
    const loop = new LiquidityBooksLoop(r.deps);
    await loop.tick();
    await loop.tick();
    const before = r.calls.length;
    r.clock.t += LIQUIDITY_REST_PERIOD_MS + MIN;
    await loop.tick();
    await loop.tick();
    expect(new Set(r.calls.slice(before).map((call) => call.coin)).size).toBe(56);
  });

  it('does nothing, with no lock and no call, when nothing is due', async () => {
    const r = await rig({ ids: ['BTC'] });
    const loop = new LiquidityBooksLoop(r.deps);
    await loop.tick();
    const locks = r.lockRuns;
    r.clock.t += MIN;
    await loop.tick();
    expect(r.lockRuns).toBe(locks);
  });
});

describe('the hourly read switched off alone', () => {
  it('reads tier A only and never a market outside it', async () => {
    const r = await rig({ ids: MANY, restOn: false });
    const loop = new LiquidityBooksLoop(r.deps);
    await loop.tick();
    await loop.tick();
    const ids = new Set(r.calls.map((call) => call.coin));
    expect(ids.size).toBe(48);
    expect([...ids].every((id) => MANY.slice(0, 48).includes(id))).toBe(true);
    expect([...r.store.rows.values()].every((row) => row.tier === 'A')).toBe(true);
  });

  it('is read from the environment: the page switch turns both off, the other turns only the hourly read off', () => {
    const was = { page: process.env.PERPS_LIQUIDITY_ENABLED, all: process.env.PERPS_LIQUIDITY_ALL_MARKETS_ENABLED };
    try {
      delete process.env.PERPS_LIQUIDITY_ENABLED;
      delete process.env.PERPS_LIQUIDITY_ALL_MARKETS_ENABLED;
      expect([PerpsLiquidityService.enabled(), PerpsLiquidityService.restEnabled()]).toEqual([true, true]);
      process.env.PERPS_LIQUIDITY_ALL_MARKETS_ENABLED = 'false';
      expect([PerpsLiquidityService.enabled(), PerpsLiquidityService.restEnabled()]).toEqual([true, false]);
      process.env.PERPS_LIQUIDITY_ALL_MARKETS_ENABLED = 'true';
      process.env.PERPS_LIQUIDITY_ENABLED = 'false';
      expect([PerpsLiquidityService.enabled(), PerpsLiquidityService.restEnabled()]).toEqual([false, false]);
    } finally {
      for (const [key, value] of [['PERPS_LIQUIDITY_ENABLED', was.page], ['PERPS_LIQUIDITY_ALL_MARKETS_ENABLED', was.all]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('with the page off builds no loop, makes no call and starts no timer', async () => {
    const was = process.env.PERPS_LIQUIDITY_ENABLED;
    process.env.PERPS_LIQUIDITY_ENABLED = 'false';
    try {
      const r = await rig();
      const getSpy = jest.spyOn(r.deps.snapshots, 'get');
      const timers = jest.spyOn(global, 'setInterval');
      const service = new PerpsLiquidityService(r.deps);
      service.startPolling();
      await new Promise((resolve) => setImmediate(resolve));
      service.stopPolling();
      expect(getSpy).not.toHaveBeenCalled();
      expect(timers).not.toHaveBeenCalled();
      expect(r.calls).toHaveLength(0);
      timers.mockRestore();
    } finally {
      if (was === undefined) delete process.env.PERPS_LIQUIDITY_ENABLED;
      else process.env.PERPS_LIQUIDITY_ENABLED = was;
    }
  });
});

describe('failures', () => {
  it('leaves a failed market alone for 3 minutes, doubled each time in a row, and goes on with the others', async () => {
    const r = await rig({ ids: ['BTC', 'ETH', 'HYPE'], answer: (coin, grain) => (coin === 'ETH' ? new Error('boom') : raw[`${coin}__${RECORDED_NAME[grain]}`]) });
    const loop = new LiquidityBooksLoop(r.deps);
    await loop.tick();
    expect(r.store.rows.has('BTC')).toBe(true);
    expect(r.store.rows.has('HYPE')).toBe(true);
    expect(r.store.rows.has('ETH')).toBe(false);
    const callsOnEth = () => r.calls.filter((call) => call.coin === 'ETH').length;
    expect(callsOnEth()).toBe(1);
    r.clock.t += LIQUIDITY_FAILED_RETRY_MS - 20_000;
    await loop.tick();
    expect(callsOnEth()).toBe(1);
    r.clock.t += 40_000;
    await loop.tick();
    expect(callsOnEth()).toBe(2);
    // The second failure doubles the wait: 6 minutes, not 3.
    r.clock.t += LIQUIDITY_FAILED_RETRY_MS + 20_000;
    await loop.tick();
    expect(callsOnEth()).toBe(2);
  });

  it('ends the pass after five failures in a row, and counts an answer that is not a book as a failure', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `F${i}`);
    const r = await rig({ ids, answer: () => ({ error: 'nope' }) });
    await new LiquidityBooksLoop(r.deps).tick();
    expect(r.calls).toHaveLength(LIQUIDITY_MAX_CONSECUTIVE_FAILURES);
    expect(r.store.rows.size).toBe(0);
  });

  it('keeps reading when the store or the table fails', async () => {
    const r = await rig({ ids: ['BTC', 'ETH'] });
    r.store.writeRow = async () => { throw new Error('redis down'); };
    r.deps.repository.upsertBooks = async () => { throw new Error('db down'); };
    await new LiquidityBooksLoop(r.deps).tick();
    expect(new Set(r.calls.map((call) => call.coin))).toEqual(new Set(['BTC', 'ETH']));
  });
});

describe('what reaches the hourly table', () => {
  it('writes a tier A market twice in an hour (its first read and the one at minute 50 or later), a market read once an hour once', async () => {
    const ids = ['BTC', 'ETH', ...fillers(46), 'xyz:CL'];
    const r = await rig({ ids });
    const loop = new LiquidityBooksLoop(r.deps);
    const hourEnd = START - 5_000 + HOUR_MS;
    while (r.clock.t < hourEnd - 5_000) {
      await loop.tick();
      r.clock.t += 15_000;
    }
    const written = (id: string) => r.writes.flat().filter((sample) => sample.market === id);
    expect(written('BTC')).toHaveLength(2);
    expect(written('BTC')[1].sampledAt).toBeGreaterThanOrEqual(START - 5_000 + 50 * MIN);
    expect(r.store.rows.get('xyz:CL')?.tier).toBe('rest');
    expect(written('xyz:CL')).toHaveLength(1);
    expect(written('xyz:CL')[0].hourMs).toBe(START - 5_000);
    expect(r.writes.every((batch) => batch.length === 1)).toBe(true);
  });
});
