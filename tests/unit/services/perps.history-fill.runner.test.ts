/**
 * The runner of the two start-up fills: it waits for a whole market list and the lock, plans from the table (so a restart
 * continues), reads the largest markets first in lanes with their own pace, leaves a failed market for another pass, ends
 * `done` or `failed`, and keeps its progress in the copy the pages read. The upstreams and the table are fakes.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {}, prismaHistorical: {} }));

import type { HistoryFill } from '../../../src/contracts/perps/history-fill';
import {
  HISTORY_FILL_ENDED_TTL_S,
  HISTORY_FILL_MAX_CONSECUTIVE_FAILURES,
  HISTORY_FILL_ROUNDS,
  HISTORY_FILL_ROUND_PAUSE_MS,
  HISTORY_FILL_RUNNING_TTL_S,
} from '../../../src/constants/perps.history-fill';
import { FillDeferred, HistoryFillJob, type FillJobConfig, type FillJobDeps } from '../../../src/services/perps/perps.history-fill.runner';
import type { FillMarket, HourSpan } from '../../../src/services/perps/perps.history-fill';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { marketsSnapshot } from '../../fixtures/perps/funding-paid-inputs';

const SPAN: HourSpan = { firstHour: 0, lastHour: 3_600_000 };

interface Harness {
  job: HistoryFillJob;
  clock: { now: number };
  sleeps: number[];
  writes: Array<{ status: HistoryFill; ttlS: number }>;
  stored: { current: HistoryFill | null };
  locks: string[];
  reads: string[];
  deps: FillJobDeps;
  setSnapshot: (snapshot: PerpsSnapshot | null) => void;
  lockHeld: { value: boolean };
}

/** `behaviour(marketId, attempt)` returns what the read does: nothing, a failure, or a deferral. */
function harness(
  snapshot: PerpsSnapshot | null,
  options: { missing?: (id: string) => boolean; behaviour?: (id: string, attempt: number) => 'ok' | 'fail' | 'defer'; lanes?: FillJobConfig['lanes'] } = {}
): Harness {
  const clock = { now: 1_000_000 };
  const sleeps: number[] = [];
  const writes: Harness['writes'] = [];
  const stored: Harness['stored'] = { current: null };
  const locks: string[] = [];
  const reads: string[] = [];
  const attempts = new Map<string, number>();
  const lockHeld = { value: false };
  let current = snapshot;
  const deps: FillJobDeps = {
    snapshots: { get: async () => current },
    lock: async (key, _ttl, run, opts) => {
      locks.push(`${key}:${opts.renew}`);
      if (lockHeld.value) return false;
      await run();
      return true;
    },
    status: {
      write: async (status, ttlS) => {
        writes.push({ status, ttlS });
        stored.current = status;
      },
      read: async () => stored.current,
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.now += ms;
    },
    now: () => clock.now,
    firstDelayMs: 0,
    tickMs: 60_000,
    roundPauseMs: HISTORY_FILL_ROUND_PAUSE_MS,
  };
  const config: FillJobConfig = {
    kind: 'funding',
    depthDays: 14,
    lockKey: 'poll:test-fill',
    lanes: options.lanes ?? { native: { spacingMs: 1_000 }, hip3: { spacingMs: 0 } },
    laneOf: (market) => (market.dex === '' ? 'native' : 'hip3'),
    plan: async (markets) => new Map(markets.filter((m) => (options.missing ?? (() => true))(m.id)).map((m) => [m.id, SPAN])),
    read: async (market: FillMarket) => {
      reads.push(market.id);
      const attempt = (attempts.get(market.id) ?? 0) + 1;
      attempts.set(market.id, attempt);
      const what = options.behaviour?.(market.id, attempt) ?? 'ok';
      if (what === 'fail') throw new Error(`upstream failed for ${market.id}`);
      if (what === 'defer') throw new FillDeferred();
    },
  };
  return { job: new HistoryFillJob(config, deps), clock, sleeps, writes, stored, locks, reads, deps, setSnapshot: (next) => void (current = next), lockHeld };
}

describe('one run of a fill', () => {
  it('reads the markets largest open interest first, lane by lane, and ends done with every market complete', async () => {
    const h = harness(await marketsSnapshot(3, 2));
    await h.job.tick();
    // The snapshot's natives are BTC (the largest) then N1, N2; the HIP-3 markets xyz:M1 then xyz:M2.
    expect(h.reads.filter((id) => !id.includes(':'))).toEqual(['BTC', 'N1', 'N2']);
    expect(h.reads.filter((id) => id.includes(':'))).toEqual(['xyz:M1', 'xyz:M2']);
    expect(h.stored.current).toMatchObject({ kind: 'funding', state: 'done', marketsDone: 5, marketsTotal: 5, marketsFailed: 0, depthDays: 14 });
    expect(h.locks).toEqual(['poll:test-fill:true']);
  });

  it('paces a lane by its own spacing: a native market is read one second after the one before', async () => {
    const h = harness(await marketsSnapshot(3, 1));
    await h.job.tick();
    expect(h.sleeps.filter((ms) => ms > 0 && ms <= 1_000)).toEqual([1_000, 1_000]);
  });

  it('counts a market that needs nothing as done from the start and reads only the missing ones (a restart continues)', async () => {
    const h = harness(await marketsSnapshot(3, 2), { missing: (id) => id === 'N2' || id === 'xyz:M2' });
    await h.job.tick();
    expect(h.reads.sort()).toEqual(['N2', 'xyz:M2']);
    expect(h.writes[0].status).toMatchObject({ state: 'running', marketsDone: 3, marketsTotal: 5 });
    expect(h.stored.current).toMatchObject({ state: 'done', marketsDone: 5, marketsTotal: 5 });
  });

  it('ends done without a read when the table misses nothing, and does not run again in this process', async () => {
    const h = harness(await marketsSnapshot(2, 1), { missing: () => false });
    await h.job.tick();
    expect(h.reads).toEqual([]);
    expect(h.stored.current).toMatchObject({ state: 'done', marketsDone: 3, marketsTotal: 3 });
    h.locks.length = 0;
    await h.job.tick();
    expect(h.locks).toEqual([]);
  });

  it('stores a running status with the short time to live while it works and the long one when it ends', async () => {
    const h = harness(await marketsSnapshot(2, 1));
    await h.job.tick();
    const running = h.writes.filter((w) => w.status.state === 'running');
    expect(running.length).toBeGreaterThan(0);
    expect(running.every((w) => w.ttlS === HISTORY_FILL_RUNNING_TTL_S)).toBe(true);
    expect(h.writes[h.writes.length - 1]).toMatchObject({ ttlS: HISTORY_FILL_ENDED_TTL_S, status: { state: 'done' } });
    expect(h.writes[0].status.startedAt).toBe(1_000_000);
  });
});

describe('what waits', () => {
  it('does nothing without a market list, or with one that is not whole, and starts once there is one', async () => {
    const h = harness(null);
    await h.job.tick();
    expect(h.locks).toEqual([]);
    const partial = await marketsSnapshot(2, 1);
    h.setSnapshot({ ...partial, perps: { ...partial.perps, complete: false }, reasons: ['HIP3_NO_COPY'] });
    await h.job.tick();
    expect(h.locks).toEqual([]);
    h.setSnapshot(await marketsSnapshot(2, 1));
    await h.job.tick();
    expect(h.stored.current?.state).toBe('done');
  });

  it('does not run while another instance holds the lock (one writer), and looks again at its next tick', async () => {
    const h = harness(await marketsSnapshot(2, 1));
    h.lockHeld.value = true;
    await h.job.tick();
    expect(h.reads).toEqual([]);
    h.lockHeld.value = false;
    await h.job.tick();
    expect(h.reads.length).toBe(3);
  });

  it('stops looking once the instance that holds the lock reports it done', async () => {
    const h = harness(await marketsSnapshot(2, 1));
    h.lockHeld.value = true;
    h.stored.current = { kind: 'funding', state: 'done', marketsDone: 3, marketsTotal: 3, marketsFailed: 0, depthDays: 14, startedAt: 1, updatedAt: 2 };
    await h.job.tick();
    h.lockHeld.value = false;
    h.locks.length = 0;
    await h.job.tick();
    expect(h.locks).toEqual([]);
  });

  it('does not start when stopped', async () => {
    const h = harness(await marketsSnapshot(2, 1));
    h.job.stop();
    await h.job.tick();
    expect(h.locks).toEqual([]);
  });
});

describe('a read that fails', () => {
  it('leaves its market for the next pass, which comes after the pause, and the run ends done when that pass reads it', async () => {
    const h = harness(await marketsSnapshot(3, 1), { behaviour: (id, attempt) => (id === 'N1' && attempt === 1 ? 'fail' : 'ok') });
    await h.job.tick();
    expect(h.reads.filter((id) => id === 'N1')).toHaveLength(2);
    expect(h.sleeps).toContain(HISTORY_FILL_ROUND_PAUSE_MS);
    expect(h.writes.some((w) => w.status.state === 'running' && w.status.marketsFailed === 1)).toBe(true);
    expect(h.stored.current).toMatchObject({ state: 'done', marketsDone: 4, marketsFailed: 0 });
  });

  it('ends failed after the last pass with the markets that were never read, and a restart would continue', async () => {
    const h = harness(await marketsSnapshot(3, 1), { behaviour: (id) => (id === 'N2' ? 'fail' : 'ok') });
    await h.job.tick();
    expect(h.reads.filter((id) => id === 'N2')).toHaveLength(HISTORY_FILL_ROUNDS);
    expect(h.stored.current).toMatchObject({ state: 'failed', marketsDone: 3, marketsTotal: 4, marketsFailed: 1 });
    expect(h.sleeps.filter((ms) => ms === HISTORY_FILL_ROUND_PAUSE_MS)).toHaveLength(HISTORY_FILL_ROUNDS - 1);
    h.locks.length = 0;
    await h.job.tick();
    expect(h.locks).toEqual([]);
  });

  it('ends a lane after five failures in a row, leaving the rest for the next pass, and the other lane goes on', async () => {
    const h = harness(await marketsSnapshot(HISTORY_FILL_MAX_CONSECUTIVE_FAILURES + 3, 2), { behaviour: (id) => (id.includes(':') ? 'ok' : 'fail') });
    await h.job.tick();
    const firstPass = h.reads.slice(0, HISTORY_FILL_MAX_CONSECUTIVE_FAILURES + 2);
    expect(firstPass.filter((id) => !id.includes(':'))).toHaveLength(HISTORY_FILL_MAX_CONSECUTIVE_FAILURES);
    expect(h.reads.filter((id) => id.includes(':'))).toEqual(['xyz:M1', 'xyz:M2']);
  });

  it('does not count a deferral (no room upstream) as a failure: the lane reads on and the market waits for the next pass', async () => {
    const h = harness(await marketsSnapshot(HISTORY_FILL_MAX_CONSECUTIVE_FAILURES + 3, 1), { behaviour: (id, attempt) => (id === 'N1' && attempt === 1 ? 'defer' : 'ok') });
    await h.job.tick();
    const firstPass = h.reads.slice(0, HISTORY_FILL_MAX_CONSECUTIVE_FAILURES + 3);
    expect(new Set(firstPass).size).toBe(HISTORY_FILL_MAX_CONSECUTIVE_FAILURES + 3);
    expect(h.stored.current).toMatchObject({ state: 'done' });
  });

  it('ends the look, without a status, when the table cannot be planned from (the next tick tries again)', async () => {
    const h = harness(await marketsSnapshot(2, 1));
    const failing = new HistoryFillJob(
      { kind: 'funding', depthDays: 14, lockKey: 'k', lanes: { native: { spacingMs: 0 } }, laneOf: () => 'native', plan: async () => { throw new Error('database down'); }, read: async () => undefined },
      h.deps
    );
    await expect(failing.tick()).resolves.toBeUndefined();
    expect(h.stored.current).toBeNull();
  });
});

describe('the timers', () => {
  afterEach(() => jest.useRealTimers());

  it('looks once after the first delay and then every tick until it has run, and stops when asked', async () => {
    jest.useFakeTimers();
    const h = harness(await marketsSnapshot(2, 1));
    h.deps.firstDelayMs = 90_000;
    const job = new HistoryFillJob(
      { kind: 'funding', depthDays: 14, lockKey: 'k', lanes: { native: { spacingMs: 0 } }, laneOf: () => 'native', plan: async () => new Map(), read: async () => undefined },
      h.deps
    );
    job.start();
    job.start();
    await jest.advanceTimersByTimeAsync(89_999);
    expect(h.stored.current).toBeNull();
    await jest.advanceTimersByTimeAsync(2);
    expect(h.stored.current?.state).toBe('done');
    job.stop();
  });
});
