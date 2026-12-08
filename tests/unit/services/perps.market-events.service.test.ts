/**
 * The events tracker with fakes: no event on a first run, no duplicate after a restart or with a second instance,
 * a lock that is held, a failed write that is repeated, a snapshot that is not whole, a Redis that cannot be asked,
 * and a quiet look that touches neither the lock nor the store.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import type { MarketEventsDeps, MarketEventsStore } from '../../../src/services/perps/perps.market-events.service';
import { MarketEventsTracker, PerpsMarketEventsService } from '../../../src/services/perps/perps.market-events.service';
import type { NewMarketEvent, TrackerState } from '../../../src/services/perps/perps.market-events';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { handSnapshot, market } from '../../fixtures/perps/oi-inputs';

const T0 = Date.UTC(2026, 11, 9, 10, 0, 17);

/** The shared Redis: a state and a lock, as two instances would see them. */
class SharedWorld {
  public state: TrackerState | null = null;
  public since: number | null = null;
  public locked = false;
  public stateReads = 0;
  public stateWrites = 0;
  public lockCalls = 0;
  /** The journal with the table's unique key (market, kind, minute). */
  public journal = new Map<string, NewMarketEvent>();
  public insertCalls = 0;
  public failInserts = 0;
  public redisDown = false;

  public store: MarketEventsStore = {
    readState: async () => {
      this.stateReads++;
      if (this.redisDown) throw new Error('Redis is not available');
      return this.state === null ? null : (JSON.parse(JSON.stringify(this.state)) as TrackerState);
    },
    writeState: async (state) => {
      this.stateWrites++;
      this.state = JSON.parse(JSON.stringify(state)) as TrackerState;
    },
    writeSince: async (ms) => {
      this.since = ms;
    },
  };

  public repository = {
    insertEvents: async (events: readonly NewMarketEvent[]): Promise<number> => {
      this.insertCalls++;
      if (this.failInserts > 0) {
        this.failInserts--;
        throw new Error('database down');
      }
      let written = 0;
      for (const event of events) {
        const key = `${event.market}|${event.kind}|${event.time}`;
        if (!this.journal.has(key)) {
          this.journal.set(key, event);
          written++;
        }
      }
      return written;
    },
  };

  public lock: MarketEventsDeps['lock'] = async (_key, _ttl, run) => {
    this.lockCalls++;
    if (this.locked) return false;
    this.locked = true;
    try {
      await run();
    } finally {
      this.locked = false;
    }
    return true;
  };

  public tracker(snapshot: () => PerpsSnapshot | null, clock: { t: number }): MarketEventsTracker {
    return new MarketEventsTracker({ snapshots: { get: async () => snapshot() }, store: this.store, repository: this.repository, lock: this.lock, now: () => clock.t });
  }
}

/** A snapshot is whole only with a HIP-3 market in it, so one that stays through every test (`xyz:KEEP`) is always added. */
const snapshotOf = (rows: Array<Parameters<typeof market>>): Promise<PerpsSnapshot> => handSnapshot([...rows, ['xyz:KEEP', {}] as Parameters<typeof market>].map(([id, over]) => market(id, over)));

describe('the events tracker', () => {
  it('stores the state on a first run and writes no event', async () => {
    const world = new SharedWorld();
    const snapshot = await snapshotOf([['BTC', { lev: 40 }], ['xyz:SP500', { lev: 20 }]]);
    await world.tracker(() => snapshot, { t: T0 }).tick();
    expect(world.state && Object.keys(world.state.markets).sort()).toEqual(['BTC', 'xyz:KEEP', 'xyz:SP500']);
    expect(world.since).toBe(T0);
    expect(world.insertCalls).toBe(0);
    expect(world.journal.size).toBe(0);
  });

  it('writes a leverage change once, native and HIP-3 alike, and a restart or a second instance adds nothing', async () => {
    const world = new SharedWorld();
    const before = await snapshotOf([['BTC', { lev: 40 }], ['xyz:SP500', { lev: 20 }]]);
    const after = await snapshotOf([['BTC', { lev: 25 }], ['xyz:SP500', { lev: 10 }]]);
    const clock = { t: T0 };
    let current: PerpsSnapshot = before;
    const first = world.tracker(() => current, clock);
    await first.tick();
    clock.t += 60_000;
    current = after;
    await first.tick();
    expect([...world.journal.values()].map((event) => [event.market, event.kind, event.from, event.to]).sort()).toEqual([
      ['BTC', 'leverage', '40', '25'],
      ['xyz:SP500', 'leverage', '20', '10'],
    ]);

    // A restart: a new tracker has no memory, reads the stored state, finds nothing to do.
    clock.t += 15_000;
    const restarted = world.tracker(() => current, clock);
    await restarted.tick();
    // A second instance that started at the same time and saw the same change from the old state: the journal's key refuses it.
    const stale = JSON.parse(JSON.stringify(world.state)) as TrackerState;
    world.state = { ...stale, markets: { ...stale.markets, BTC: { ...stale.markets.BTC, maxLeverage: 40 } } };
    await world.tracker(() => current, { t: clock.t + 5_000 }).tick();
    expect(world.journal.size).toBe(2);
    expect(world.insertCalls).toBe(2);
  });

  it('two instances looking at the same moment: the lock lets one work, the other leaves', async () => {
    const world = new SharedWorld();
    const before = await snapshotOf([['BTC', { lev: 40 }]]);
    const after = await snapshotOf([['BTC', { lev: 25 }]]);
    const clock = { t: T0 };
    let current = before;
    const a = world.tracker(() => current, clock);
    const b = world.tracker(() => current, clock);
    await a.tick();
    current = after;
    clock.t += 60_000;
    world.locked = true;
    await b.tick();
    expect(world.journal.size).toBe(0);
    world.locked = false;
    await Promise.all([a.tick(), b.tick()]);
    expect(world.journal.size).toBe(1);
  });

  it('a failed write leaves the state as it was, and the next look writes the change', async () => {
    const world = new SharedWorld();
    const before = await snapshotOf([['BTC', { lev: 40 }]]);
    const after = await snapshotOf([['BTC', { lev: 25 }]]);
    const clock = { t: T0 };
    let current = before;
    const tracker = world.tracker(() => current, clock);
    await tracker.tick();
    current = after;
    clock.t += 60_000;
    world.failInserts = 1;
    await tracker.tick();
    expect(world.journal.size).toBe(0);
    expect(world.state?.markets.BTC.maxLeverage).toBe(40);
    clock.t += 15_000;
    await tracker.tick();
    expect(world.journal.size).toBe(1);
    expect(world.state?.markets.BTC.maxLeverage).toBe(25);
  });

  it('a quiet look touches neither the lock nor the store nor the table', async () => {
    const world = new SharedWorld();
    const snapshot = await snapshotOf([['BTC', { lev: 40 }]]);
    const clock = { t: T0 };
    const tracker = world.tracker(() => snapshot, clock);
    await tracker.tick();
    const [locks, reads, writes] = [world.lockCalls, world.stateReads, world.stateWrites];
    for (let i = 0; i < 20; i++) {
      clock.t += 15_000;
      await tracker.tick();
    }
    expect([world.lockCalls, world.stateReads, world.stateWrites, world.insertCalls]).toEqual([locks, reads, writes, 0]);
  });

  it('reads nothing of a snapshot that is missing, or not whole', async () => {
    const world = new SharedWorld();
    const clock = { t: T0 };
    await world.tracker(() => null, clock).tick();
    const whole = await snapshotOf([['BTC', { lev: 40 }]]);
    const partial: PerpsSnapshot = { ...whole, perps: { ...whole.perps, complete: false }, reasons: ['HIP3_NO_COPY'] };
    await world.tracker(() => partial, clock).tick();
    expect(world.lockCalls).toBe(0);
    expect(world.state).toBeNull();
  });

  it('a Redis that cannot be asked is not a first run: no state is written over the real one', async () => {
    const world = new SharedWorld();
    const snapshot = await snapshotOf([['BTC', { lev: 40 }]]);
    const clock = { t: T0 };
    await world.tracker(() => snapshot, clock).tick();
    const kept = JSON.stringify(world.state);
    world.redisDown = true;
    const other = await snapshotOf([['BTC', { lev: 25 }]]);
    await world.tracker(() => other, clock).tick();
    expect(JSON.stringify(world.state)).toBe(kept);
    expect(world.journal.size).toBe(0);
  });

  it('a market that disappears is journalled after ten minutes, and comes back as a listing', async () => {
    const world = new SharedWorld();
    const both = await snapshotOf([['BTC', { lev: 40 }], ['xyz:SP500', { lev: 20 }]]);
    const one = await snapshotOf([['BTC', { lev: 40 }]]);
    const clock = { t: T0 };
    let current = both;
    const tracker = world.tracker(() => current, clock);
    await tracker.tick();
    current = one;
    for (let i = 0; i < 50; i++) {
      clock.t += 15_000;
      await tracker.tick();
    }
    expect([...world.journal.values()].map((event) => [event.market, event.kind])).toEqual([['xyz:SP500', 'delisted']]);
    current = both;
    clock.t += 15_000;
    await tracker.tick();
    expect([...world.journal.values()].map((event) => [event.market, event.kind])).toEqual([['xyz:SP500', 'delisted'], ['xyz:SP500', 'listed']]);
  });
});

describe('the switch', () => {
  const OLD = process.env.PERPS_MARKET_PAGE_ENABLED;
  afterEach(() => {
    if (OLD === undefined) delete process.env.PERPS_MARKET_PAGE_ENABLED;
    else process.env.PERPS_MARKET_PAGE_ENABLED = OLD;
  });

  it('PERPS_MARKET_PAGE_ENABLED=false starts nothing: no look, no lock', async () => {
    process.env.PERPS_MARKET_PAGE_ENABLED = 'false';
    const get = jest.fn(async () => null);
    const lock = jest.fn(async () => true);
    const world = new SharedWorld();
    const service = new PerpsMarketEventsService({ snapshots: { get }, store: world.store, repository: world.repository, lock, now: () => T0 });
    service.startPolling();
    await Promise.resolve();
    service.stopPolling();
    expect(get).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
  });
});
