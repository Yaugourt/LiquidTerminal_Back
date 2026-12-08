/**
 * The loops that keep the paid funding rates (R-F1 native markets from HypeDexer, R-F2 HIP-3 markets from
 * Hyperliquid): off by default (no loop, no client, no call), the tiers and their cadence, the weight gate, the
 * budget of a pass, the resumption after an outage, a failing or an empty answer, and what is stored. The upstreams
 * and the table are fakes fed by the recorded Hyperliquid answers.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {}, prismaHistorical: {} }));

import { HypeDexerFundingClient } from '../../../src/clients/hypedexer/rest/funding/funding.client';
import { HyperliquidSeriesClient } from '../../../src/clients/hyperliquid/perp/perp.series.client';
import {
  FUNDING_PAID_FAILED_RETRY_MS,
  FUNDING_PAID_HIP3_CALLS_PER_PASS,
  FUNDING_PAID_HIP3_HOT_MARKETS,
  FUNDING_PAID_HIP3_LOCK,
  FUNDING_PAID_MAX_CONSECUTIVE_FAILURES,
  FUNDING_PAID_NATIVE_CALLS_PER_PASS,
  FUNDING_PAID_NATIVE_LOCK,
  FUNDING_PAID_NATIVE_SPACING_MS,
  FUNDING_PAID_NATIVE_TAIL,
  FUNDING_PAID_SLOW_EVERY_HOURS,
  FUNDING_PAID_SOURCE_HYPEDEXER,
  FUNDING_PAID_SOURCE_HYPERLIQUID,
} from '../../../src/constants/perps.funding-paid';
import { hyperliquidWeightMeter } from '../../../src/utils/hyperliquid-weight-meter';
import { hypedexerCreditMeter } from '../../../src/utils/hypedexer-credit-meter';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import {
  FundingPaidLoop,
  PerpsFundingPaidService,
  paymentReaders,
  type PaidLoopConfig,
  type PaidLoopDeps,
  type PaymentReader,
} from '../../../src/services/perps/perps.funding-paid.service';
import { latestPaidHour, tailOf } from '../../../src/services/perps/perps.funding-paid';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { FIRST_ROW_HOUR, HOUR_MS, RECORDED, fakeTable, marketsSnapshot, paymentsBetween, type FakeRow } from '../../fixtures/perps/funding-paid-inputs';

/** The moment the newest payment is the one of the row `FIRST_ROW_HOUR + hours`: a minute after the payment's hour. */
const nowFor = (hours: number): number => FIRST_ROW_HOUR + hours * HOUR_MS + HOUR_MS + 60_000;

interface Harness {
  clock: { now: number };
  sleeps: number[];
  table: ReturnType<typeof fakeTable>;
  deps: PaidLoopDeps;
  locks: string[];
  setSnapshot: (snapshot: PerpsSnapshot | null) => void;
}

function harness(snapshot: PerpsSnapshot | null, initial: Record<string, FakeRow> = {}): Harness {
  const clock = { now: nowFor(5) };
  const sleeps: number[] = [];
  const locks: string[] = [];
  const table = fakeTable(initial);
  let current = snapshot;
  const deps: PaidLoopDeps = {
    snapshots: { get: async () => current },
    repository: table.repository,
    lock: async (key, _ttl, run, options) => {
      locks.push(`${key}:${options.renew}`);
      await run();
      return true;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.now += ms;
    },
    now: () => clock.now,
  };
  return { clock, sleeps, table, deps, locks, setSnapshot: (next) => void (current = next) };
}

/** What an upstream answers: the recorded payments of the window, or a stand-in for a market that has no recording. */
const answering = (calls: Array<{ id: string; start: number; end: number }>): PaymentReader => async (candidate, window) => {
  calls.push({ id: candidate.id, start: window.startTime, end: window.endTime });
  return paymentsBetween(candidate.id, window.startTime, window.endTime);
};

const nativeConfig = (read: PaymentReader, over: Partial<PaidLoopConfig> = {}): PaidLoopConfig => ({
  name: 'hypedexer',
  lockKey: FUNDING_PAID_NATIVE_LOCK,
  source: FUNDING_PAID_SOURCE_HYPEDEXER,
  owns: (candidate) => candidate.tier === 'native',
  callsPerPass: FUNDING_PAID_NATIVE_CALLS_PER_PASS,
  spacingMs: FUNDING_PAID_NATIVE_SPACING_MS,
  read,
  ...over,
});

const hip3Config = (read: PaymentReader, over: Partial<PaidLoopConfig> = {}): PaidLoopConfig => ({
  name: 'hyperliquid',
  lockKey: FUNDING_PAID_HIP3_LOCK,
  source: FUNDING_PAID_SOURCE_HYPERLIQUID,
  owns: (candidate) => candidate.tier !== 'native',
  callsPerPass: FUNDING_PAID_HIP3_CALLS_PER_PASS,
  spacingMs: 10,
  read,
  ...over,
});

const paidHoursOf = (table: ReturnType<typeof fakeTable>, market: string): number[] =>
  [...table.rows]
    .filter(([key, row]) => key.startsWith(`${market}|`) && row.fundingPaid !== null)
    .map(([key]) => Number(key.slice(key.lastIndexOf('|') + 1)))
    .sort((a, b) => a - b);

beforeEach(() => jest.clearAllMocks());

describe('the switch', () => {
  const OLD = process.env.PERPS_FUNDING_PAID_ENABLED;
  afterEach(() => {
    jest.useRealTimers();
    if (OLD === undefined) delete process.env.PERPS_FUNDING_PAID_ENABLED;
    else process.env.PERPS_FUNDING_PAID_ENABLED = OLD;
  });

  it.each([undefined, '', 'false', '1', 'yes'])('is off by default (%p): no loop, no timer, no client, no snapshot read, no call', async (value) => {
    jest.useFakeTimers();
    if (value === undefined) delete process.env.PERPS_FUNDING_PAID_ENABLED;
    else process.env.PERPS_FUNDING_PAID_ENABLED = value;
    const hd = jest.spyOn(HypeDexerFundingClient, 'getInstance');
    const hl = jest.spyOn(HyperliquidSeriesClient, 'getInstance');
    const h = harness(await marketsSnapshot(3, 3));
    const snapshots = jest.spyOn(h.deps.snapshots, 'get');
    const readers = { native: jest.fn(), hip3: jest.fn() };
    const service = new PerpsFundingPaidService(readers, h.deps, () => true);
    service.startPolling();
    jest.advanceTimersByTime(10 * 60_000);
    service.stopPolling();
    expect(PerpsFundingPaidService.enabled()).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    expect(readers.native).not.toHaveBeenCalled();
    expect(readers.hip3).not.toHaveBeenCalled();
    expect(snapshots).not.toHaveBeenCalled();
    expect(h.table.calls.reads).toBe(0);
    expect(h.table.calls.writes).toHaveLength(0);
    // The default clients are not even built.
    expect(hd).not.toHaveBeenCalled();
    expect(hl).not.toHaveBeenCalled();
  });

  it('starts the two loops, each with its own timer, when PERPS_FUNDING_PAID_ENABLED=true, and stops them', async () => {
    jest.useFakeTimers();
    process.env.PERPS_FUNDING_PAID_ENABLED = 'true';
    const h = harness(null);
    const service = new PerpsFundingPaidService({ native: jest.fn(), hip3: jest.fn() }, h.deps, () => true);
    service.startPolling();
    expect(jest.getTimerCount()).toBe(2);
    service.stopPolling();
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('a native market, from HypeDexer', () => {
  it('reads the last 6 hours of a market with nothing stored, in one call for exactly those payments, and stores them under their rows', async () => {
    const h = harness(await marketsSnapshot(1, 0));
    const calls: Array<{ id: string; start: number; end: number }> = [];
    const loop = new FundingPaidLoop(nativeConfig(answering(calls)), h.deps);
    await loop.tick();

    const latest = latestPaidHour(h.clock.now);
    expect(latest).toBe(FIRST_ROW_HOUR + 5 * HOUR_MS);
    expect(calls).toEqual([{ id: 'BTC', start: latest - 4 * HOUR_MS, end: latest + 2 * HOUR_MS - 1 }]);
    expect(paidHoursOf(h.table, 'BTC')).toEqual([0, 1, 2, 3, 4, 5].map((k) => FIRST_ROW_HOUR + k * HOUR_MS));
    const first = h.table.rows.get(h.table.key('BTC', FIRST_ROW_HOUR)) as FakeRow;
    expect(first).toEqual({ dex: '', oiUsd: null, fundingSampled: null, fundingPaid: Number(RECORDED.BTC[0].fundingRate), sampledAt: RECORDED.BTC[0].time, source: 'hd_paid' });
    expect(h.locks).toEqual([`${FUNDING_PAID_NATIVE_LOCK}:true`]);
  });

  it('does nothing more in the same hour: no lock, no table read, no call', async () => {
    const h = harness(await marketsSnapshot(2, 0));
    const calls: Array<{ id: string; start: number; end: number }> = [];
    const loop = new FundingPaidLoop(nativeConfig(answering(calls)), h.deps);
    await loop.tick();
    const reads = h.table.calls.reads;
    const locks = h.locks.length;
    const made = calls.length;
    h.clock.now += 5 * 60_000;
    await loop.tick();
    await loop.tick();
    expect(h.table.calls.reads).toBe(reads);
    expect(h.locks).toHaveLength(locks);
    expect(calls).toHaveLength(made);
  });

  it('reads the one new hour, and only that, when the next payment is made', async () => {
    const h = harness(await marketsSnapshot(1, 0));
    const calls: Array<{ id: string; start: number; end: number }> = [];
    const loop = new FundingPaidLoop(nativeConfig(answering(calls)), h.deps);
    await loop.tick();
    h.clock.now = nowFor(6);
    await loop.tick();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ id: 'BTC', start: FIRST_ROW_HOUR + 7 * HOUR_MS, end: FIRST_ROW_HOUR + 8 * HOUR_MS - 1 });
    expect(paidHoursOf(h.table, 'BTC')).toHaveLength(7);
  });

  it('waits for the payment to settle: nothing is read in the first minute after the hour', async () => {
    const h = harness(await marketsSnapshot(1, 0));
    const calls: Array<{ id: string; start: number; end: number }> = [];
    const loop = new FundingPaidLoop(nativeConfig(answering(calls)), h.deps);
    h.clock.now = FIRST_ROW_HOUR + 6 * HOUR_MS + 59_000;
    await loop.tick();
    expect(latestPaidHour(h.clock.now)).toBe(FIRST_ROW_HOUR + 4 * HOUR_MS);
    expect(calls[0].end).toBe(FIRST_ROW_HOUR + 4 * HOUR_MS + 2 * HOUR_MS - 1);
  });

  it('never makes a call for an hour a market already has, and reads only the markets that are behind', async () => {
    const stored = (hour: number): FakeRow => ({ dex: '', oiUsd: 5, fundingSampled: 0.1, fundingPaid: 0.2, sampledAt: hour, source: 'snapshot' });
    const latest = FIRST_ROW_HOUR + 5 * HOUR_MS;
    const h = harness(await marketsSnapshot(2, 0), { [`BTC|${latest}`]: stored(latest) });
    const calls: Array<{ id: string; start: number; end: number }> = [];
    await new FundingPaidLoop(nativeConfig(answering(calls)), h.deps).tick();
    expect(calls.map((call) => call.id)).toEqual(['N1']);
  });
});

describe('what is stored', () => {
  it('writes each market as soon as it is read, with the hour, the rate, the payment time and who paid', async () => {
    const h = harness(await marketsSnapshot(1, 2));
    await new FundingPaidLoop(hip3Config(answering([])), h.deps).tick();
    const batch = h.table.calls.writes.find((rows) => rows[0].market === 'xyz:M1');
    expect(batch).toBeDefined();
    expect(batch?.length).toBe(8);
    expect(batch?.[0]).toEqual({ market: 'xyz:M1', dex: 'xyz', hourMs: expect.any(Number), rate: 0.0000125, paidAtMs: expect.any(Number), source: 'hl_paid' });
    expect(h.table.calls.writes.map((rows) => rows[0].market)).toEqual(['xyz:M1', 'xyz:M2']);
  });

  it('keeps the sampled rate and the open interest of a row the sampler already wrote, and only sets the paid rate', async () => {
    const hour = FIRST_ROW_HOUR + 5 * HOUR_MS;
    const sampled: FakeRow = { dex: '', oiUsd: 123_456, fundingSampled: 0.00001, fundingPaid: null, sampledAt: hour + 55 * 60_000, source: 'snapshot' };
    const h = harness(await marketsSnapshot(1, 0), { [`BTC|${hour}`]: sampled });
    await new FundingPaidLoop(nativeConfig(answering([])), h.deps).tick();
    expect(h.table.rows.get(`BTC|${hour}`)).toEqual({ ...sampled, fundingPaid: Number(RECORDED.BTC[5].fundingRate) });
    // The hours the sampler had no row for are created with the funding columns only.
    expect(h.table.rows.get(`BTC|${FIRST_ROW_HOUR}`)).toMatchObject({ oiUsd: null, fundingSampled: null, source: 'hd_paid' });
  });
});

describe('resuming after an outage', () => {
  it('fills a gap from the last stored hour, 6 hours at a time, oldest first, over the next ticks', async () => {
    const latest = FIRST_ROW_HOUR + 5 * HOUR_MS;
    const lastStored = latest - 14 * HOUR_MS;
    const h = harness(await marketsSnapshot(1, 0), { [`BTC|${lastStored}`]: { dex: '', oiUsd: null, fundingSampled: null, fundingPaid: 0.1, sampledAt: lastStored, source: 'hd_paid' } });
    const calls: Array<{ id: string; start: number; end: number }> = [];
    // The recording holds 30 hours from FIRST_ROW_HOUR: the answer for earlier hours is the stand-in market's.
    const loop = new FundingPaidLoop(nativeConfig(async (candidate, window) => {
      calls.push({ id: candidate.id, start: window.startTime, end: window.endTime });
      return paymentsBetween('SYNTHETIC', window.startTime, window.endTime);
    }), h.deps);

    await loop.tick();
    expect(calls).toHaveLength(1);
    expect(paidHoursOf(h.table, 'BTC')).toEqual([lastStored, ...[13, 12, 11, 10, 9, 8].map((back) => latest - back * HOUR_MS)]);
    await loop.tick();
    await loop.tick();
    expect(calls).toHaveLength(3);
    expect(paidHoursOf(h.table, 'BTC').at(-1)).toBe(latest);
    // Never more than the tail in one call.
    for (const call of calls) expect(Math.round((call.end - call.start) / HOUR_MS)).toBeLessThanOrEqual(FUNDING_PAID_NATIVE_TAIL + 1);
    await loop.tick();
    expect(calls).toHaveLength(3);
  });

  it('does not go back further than two days: an older gap is the backfill job, not the hourly tail', async () => {
    const latest = FIRST_ROW_HOUR + 5 * HOUR_MS;
    const longAgo = latest - 30 * 24 * HOUR_MS;
    const h = harness(await marketsSnapshot(1, 0), { [`BTC|${longAgo}`]: { dex: '', oiUsd: null, fundingSampled: null, fundingPaid: 0.1, sampledAt: longAgo, source: 'hd_paid' } });
    const calls: Array<{ id: string; start: number; end: number }> = [];
    await new FundingPaidLoop(nativeConfig(answering(calls)), h.deps).tick();
    expect(calls).toHaveLength(1);
    expect(calls[0].start).toBe(latest - 4 * HOUR_MS);
  });
});

describe('failures and empty answers', () => {
  it('leaves the table untouched when a call fails, leaves that market alone for 10 minutes, then asks again', async () => {
    const h = harness(await marketsSnapshot(2, 0));
    let fail = true;
    const calls: string[] = [];
    const loop = new FundingPaidLoop(nativeConfig(async (candidate, window) => {
      calls.push(candidate.id);
      if (candidate.id === 'BTC' && fail) throw new Error('HypeDexer is down');
      return paymentsBetween(candidate.id, window.startTime, window.endTime);
    }), h.deps);

    await loop.tick();
    expect(calls).toEqual(['BTC', 'N1']);
    expect(paidHoursOf(h.table, 'BTC')).toEqual([]);
    expect(paidHoursOf(h.table, 'N1')).toHaveLength(6);
    expect(logDeduplicator.warn).toHaveBeenCalledWith(expect.stringContaining('some reads failed'), expect.objectContaining({ failed: 1, lastError: 'HypeDexer is down' }));

    h.clock.now += 5 * 60_000;
    await loop.tick();
    expect(calls).toEqual(['BTC', 'N1']);

    fail = false;
    h.clock.now += FUNDING_PAID_FAILED_RETRY_MS;
    await loop.tick();
    expect(calls).toEqual(['BTC', 'N1', 'BTC']);
    expect(paidHoursOf(h.table, 'BTC')).toHaveLength(6);
    h.clock.now += 60_000;
    await loop.tick();
    expect(calls).toHaveLength(3);
  });

  it(`ends the pass after ${FUNDING_PAID_MAX_CONSECUTIVE_FAILURES} failures in a row`, async () => {
    const h = harness(await marketsSnapshot(10, 0));
    const calls: string[] = [];
    await new FundingPaidLoop(nativeConfig(async (candidate) => {
      calls.push(candidate.id);
      throw new Error('boom');
    }), h.deps).tick();
    expect(calls).toHaveLength(FUNDING_PAID_MAX_CONSECUTIVE_FAILURES);
    expect(h.table.calls.writes).toHaveLength(0);
  });

  it('treats an answer that is not a list as a failure, and writes nothing', async () => {
    const h = harness(await marketsSnapshot(1, 0));
    await new FundingPaidLoop(nativeConfig(async () => ({ error: 'nope' }) as unknown as []), h.deps).tick();
    expect(h.table.calls.writes).toHaveLength(0);
    expect(logDeduplicator.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ failed: 1, lastError: 'Unexpected fundingHistory payload' }));
  });

  it('does not take an empty answer for an error: nothing is written, nothing is logged as a warning, and the market is asked again at the next payment, not before', async () => {
    const h = harness(await marketsSnapshot(2, 0));
    const calls: string[] = [];
    const loop = new FundingPaidLoop(nativeConfig(async (candidate, window) => {
      calls.push(candidate.id);
      return candidate.id === 'BTC' ? [] : paymentsBetween(candidate.id, window.startTime, window.endTime);
    }), h.deps);
    await loop.tick();
    expect(calls).toEqual(['BTC', 'N1']);
    expect(paidHoursOf(h.table, 'BTC')).toEqual([]);
    expect(logDeduplicator.warn).not.toHaveBeenCalled();
    h.clock.now += 10 * 60_000;
    await loop.tick();
    expect(calls).toEqual(['BTC', 'N1']);
    h.clock.now = nowFor(6);
    await loop.tick();
    expect(calls.filter((id) => id === 'BTC')).toHaveLength(2);
  });

  it('does not run when there is no market list yet, and never throws when the table cannot be read', async () => {
    const h = harness(null);
    const read = jest.fn(async () => []);
    const loop = new FundingPaidLoop(nativeConfig(read), h.deps);
    await expect(loop.tick()).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    h.setSnapshot(await marketsSnapshot(1, 0));
    h.table.repository.readLastPaidHours.mockRejectedValueOnce(new Error('connection refused'));
    await expect(loop.tick()).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    await loop.tick();
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('the budget and the pace of a pass', () => {
  it(`reads ${FUNDING_PAID_NATIVE_CALLS_PER_PASS} markets at most per pass, ${FUNDING_PAID_NATIVE_SPACING_MS} ms apart, the largest first, and the rest at the next tick`, async () => {
    const h = harness(await marketsSnapshot(100, 0));
    const calls: Array<{ id: string; start: number; end: number }> = [];
    const loop = new FundingPaidLoop(nativeConfig(answering(calls)), h.deps);
    await loop.tick();
    expect(calls).toHaveLength(FUNDING_PAID_NATIVE_CALLS_PER_PASS);
    expect(calls[0].id).toBe('BTC');
    expect(calls[1].id).toBe('N1');
    expect(h.sleeps).toEqual(Array.from({ length: FUNDING_PAID_NATIVE_CALLS_PER_PASS - 1 }, () => FUNDING_PAID_NATIVE_SPACING_MS));
    await loop.tick();
    expect(calls).toHaveLength(100);
    expect(new Set(calls.map((call) => call.id)).size).toBe(100);
    await loop.tick();
    expect(calls).toHaveLength(100);
  });

  it('runs one pass at a time', async () => {
    const h = harness(await marketsSnapshot(1, 0));
    let release: () => void = () => undefined;
    const read = jest.fn(() => new Promise<[]>((resolve) => void (release = () => resolve([]))));
    const loop = new FundingPaidLoop(nativeConfig(read), h.deps);
    const first = loop.tick();
    await new Promise((resolve) => setImmediate(resolve));
    await loop.tick();
    expect(read).toHaveBeenCalledTimes(1);
    release();
    await first;
  });
});

describe('Hyperliquid weight gate', () => {
  it('makes no call and writes nothing while the minute has no room, and reads when it has', async () => {
    const h = harness(await marketsSnapshot(0, 3));
    let room = false;
    const calls: Array<{ id: string; start: number; end: number }> = [];
    const loop = new FundingPaidLoop(hip3Config(answering(calls), { hasRoom: () => room }), h.deps);
    await loop.tick();
    expect(calls).toHaveLength(0);
    expect(h.table.calls.writes).toHaveLength(0);
    // Not a failure: the hour is not complete, the next tick looks again.
    expect(logDeduplicator.warn).not.toHaveBeenCalled();
    h.clock.now += 60_000;
    await loop.tick();
    expect(calls).toHaveLength(0);
    room = true;
    h.clock.now += 60_000;
    await loop.tick();
    expect(calls.map((call) => call.id)).toEqual(['xyz:M1', 'xyz:M2', 'xyz:M3']);
  });

  it('asks again before every call: a pass stops where the weight runs out and the next tick resumes there', async () => {
    const h = harness(await marketsSnapshot(0, 5));
    let remaining = 2;
    const calls: Array<{ id: string; start: number; end: number }> = [];
    const loop = new FundingPaidLoop(hip3Config(answering(calls), { hasRoom: () => remaining-- > 0 }), h.deps);
    await loop.tick();
    expect(calls.map((call) => call.id)).toEqual(['xyz:M1', 'xyz:M2']);
    remaining = 100;
    await loop.tick();
    expect(calls.map((call) => call.id)).toEqual(['xyz:M1', 'xyz:M2', 'xyz:M3', 'xyz:M4', 'xyz:M5']);
  });

  it('does not gate HypeDexer, which spends no Hyperliquid weight', async () => {
    const h = harness(await marketsSnapshot(2, 0));
    const calls: Array<{ id: string; start: number; end: number }> = [];
    await new FundingPaidLoop(nativeConfig(answering(calls)), h.deps).tick();
    expect(calls).toHaveLength(2);
  });
});

describe('the tiers of the HIP-3 markets and their cadence', () => {
  /** Ticks until the hour is complete (at most `limit` ticks, a minute apart). */
  async function runHour(loop: FundingPaidLoop, h: Harness, hours: number, limit = 12): Promise<void> {
    h.clock.now = nowFor(hours);
    for (let tick = 0; tick < limit; tick++) {
      await loop.tick();
      h.clock.now += 60_000;
    }
  }

  it('reads the 40 largest every hour, and each of the others once in six hours, never in one burst', async () => {
    const hip3 = FUNDING_PAID_HIP3_HOT_MARKETS + 12;
    const h = harness(await marketsSnapshot(0, hip3));
    const calls: Array<{ id: string; start: number; end: number }> = [];
    const loop = new FundingPaidLoop(hip3Config(answering(calls)), h.deps);

    // A cold start reads every market once (none has a rate yet), 16 calls a tick.
    await runHour(loop, h, 6);
    expect(new Set(calls.map((call) => call.id)).size).toBe(hip3);
    expect(calls).toHaveLength(hip3);

    // Then six hours in a row: the hot markets every hour, the slow ones once.
    const before = calls.length;
    for (let hour = 7; hour < 7 + FUNDING_PAID_SLOW_EVERY_HOURS; hour++) {
      const hourBefore = calls.length;
      await runHour(loop, h, hour);
      const perMarket = new Map<string, number>();
      for (const call of calls.slice(hourBefore)) perMarket.set(call.id, (perMarket.get(call.id) ?? 0) + 1);
      for (let rank = 1; rank <= FUNDING_PAID_HIP3_HOT_MARKETS; rank++) expect(perMarket.get(`xyz:M${rank}`)).toBe(1);
      // No hour reads more than the hot markets and the slow ones whose slot it is.
      expect(calls.length - hourBefore).toBeLessThan(FUNDING_PAID_HIP3_HOT_MARKETS + 12);
    }
    const slow = calls.slice(before).filter((call) => Number(call.id.slice(5)) > FUNDING_PAID_HIP3_HOT_MARKETS);
    const perSlow = new Map<string, number>();
    for (const call of slow) perSlow.set(call.id, (perSlow.get(call.id) ?? 0) + 1);
    expect(perSlow.size).toBe(12);
    expect([...perSlow.values()].every((count) => count === 1)).toBe(true);
    // Every market ends up to date at the latest payment.
    expect(paidHoursOf(h.table, 'xyz:M1').at(-1)).toBe(FIRST_ROW_HOUR + (6 + FUNDING_PAID_SLOW_EVERY_HOURS) * HOUR_MS);
  });

  it('reads a HIP-3 market 8 hours at most per call, as the market snapshot names it', async () => {
    const h = harness(await marketsSnapshot(0, 1));
    const calls: Array<{ id: string; start: number; end: number }> = [];
    await new FundingPaidLoop(hip3Config(answering(calls)), h.deps).tick();
    expect(calls[0].id).toBe('xyz:M1');
    expect(Math.round((calls[0].end + 1 - calls[0].start) / HOUR_MS)).toBe(tailOf({ id: 'xyz:M1', dex: 'xyz', tier: 'hip3-hot' }));
  });
});

describe('the clients', () => {
  it('reads a native market from HypeDexer with the hours asked for as text, and a HIP-3 market from Hyperliquid by the id the snapshot gives', async () => {
    const provider = { getFundingHistory: jest.fn(async () => RECORDED.BTC.slice(0, 2)) };
    const hyperliquid = { fundingHistory: jest.fn(async () => [...RECORDED['xyz:XYZ100'].slice(0, 2)]) };
    const readers = paymentReaders(provider, hyperliquid);
    const window = { firstHour: FIRST_ROW_HOUR, lastHour: FIRST_ROW_HOUR + HOUR_MS, startTime: FIRST_ROW_HOUR + HOUR_MS, endTime: FIRST_ROW_HOUR + 3 * HOUR_MS - 1 };
    await readers.native({ id: 'BTC', dex: '', tier: 'native' }, window);
    await readers.hip3({ id: 'xyz:XYZ100', dex: 'xyz', tier: 'hip3-hot' }, window);
    expect(provider.getFundingHistory).toHaveBeenCalledWith({ coin: 'BTC', startTime: String(window.startTime), endTime: String(window.endTime), limit: 6 });
    expect(hyperliquid.fundingHistory).toHaveBeenCalledWith('xyz:XYZ100', window.startTime, window.endTime);
  });

  it('rejects a HypeDexer answer that is not a list, instead of reading it as empty', async () => {
    const readers = paymentReaders({ getFundingHistory: async () => ({ unexpected: true }) }, { fundingHistory: async () => [] });
    await expect(readers.native({ id: 'BTC', dex: '', tier: 'native' }, { firstHour: 0, lastHour: 0, startTime: 0, endTime: 1 })).rejects.toThrow('Unexpected fundingHistory payload');
  });

  describe('HypeDexer credits of a tail read', () => {
    const realFetch = global.fetch;
    afterEach(() => {
      jest.restoreAllMocks();
      global.fetch = realFetch;
    });

    it('goes through the HypeDexer client, which meters the call from the cost header of its answer', async () => {
      const record = jest.spyOn(hypedexerCreditMeter, 'record').mockImplementation(() => undefined);
      const fetchMock = jest.fn(async (_url: string) => {
        const body = JSON.stringify({ success: true, data: RECORDED.BTC.slice(0, 1) });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json', 'x-credit-cost': '3', 'x-credit-balance': '999000000000' } });
      });
      global.fetch = fetchMock as unknown as typeof fetch;
      const window = { firstHour: FIRST_ROW_HOUR, lastHour: FIRST_ROW_HOUR, startTime: FIRST_ROW_HOUR + HOUR_MS, endTime: FIRST_ROW_HOUR + 2 * HOUR_MS - 1 };
      const payments = await paymentReaders().native({ id: 'BTC', dex: '', tier: 'native' }, window);
      expect(payments).toEqual(RECORDED.BTC.slice(0, 1));
      const url = new URL(String(fetchMock.mock.calls[0][0]));
      expect(url.pathname).toBe('/funding/fundingHistory');
      expect(Object.fromEntries(url.searchParams)).toEqual({ coin: 'BTC', startTime: String(window.startTime), endTime: String(window.endTime), limit: '6' });
      expect(record).toHaveBeenCalledWith(expect.stringContaining('/funding/fundingHistory'), '3', '999000000000');
    });
  });

  describe('Hyperliquid weight of a tail read', () => {
    const realFetch = global.fetch;
    beforeEach(() => hyperliquidWeightMeter.reset());
    afterEach(() => {
      hyperliquidWeightMeter.reset();
      global.fetch = realFetch;
    });

    it('sends the window to Hyperliquid and counts the call at 20 weight for 8 rows (20 + 1 per 20 rows)', async () => {
      const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
        void init;
        return new Response(JSON.stringify(RECORDED['xyz:XYZ100'].slice(0, 8)), { status: 200, headers: { 'content-type': 'application/json' } });
      });
      global.fetch = fetchMock as unknown as typeof fetch;
      const rows = await new HyperliquidSeriesClient().fundingHistory('xyz:XYZ100', 1000, 2000);
      expect(rows).toHaveLength(8);
      expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ type: 'fundingHistory', coin: 'xyz:XYZ100', startTime: 1000, endTime: 2000 });
      expect(hyperliquidWeightMeter.runningWeight()).toBe(20);
    });

    it('still sends no endTime when none is given (the Overview line)', async () => {
      const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
        void init;
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      });
      global.fetch = fetchMock as unknown as typeof fetch;
      await new HyperliquidSeriesClient().fundingHistory('BTC', 5);
      expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ type: 'fundingHistory', coin: 'BTC', startTime: 5 });
    });
  });
});
