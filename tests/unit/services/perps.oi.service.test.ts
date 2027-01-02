/**
 * The Open interest tab's service: what the scheduler keeps (one view over the hourly table), how an answer is
 * built from the last copy and the snapshot and kept once per copy, and that a request never reads the table.
 * The database and the scheduler are fakes: nothing else is reachable.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: { getInstance: () => ({ getUniverse: () => { throw new Error('the default source must not be used'); } }) },
  HIP3_LIVE_MAX_AGE_MS: 100_000,
}));

import { OI_SAMPLES_ACTIVE_S, OI_SAMPLES_IDLE_S, OI_SAMPLES_VIEW_KEY } from '../../../src/constants/perps.oi';
import { perpsOiSchema, type OiSamples } from '../../../src/contracts/perps/oi';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { oiSampleHours } from '../../../src/services/perps/perps.oi';
import { PerpsOiService, type OiDeps } from '../../../src/services/perps/perps.oi.service';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import type { SerializedAnswer } from '../../../src/services/perps/perps.markets';
import type { LimitsView } from '../../../src/services/perps/perps.reference';
import { PERPS_LIMITS_STALE_AFTER_MS } from '../../../src/constants/perps.cache';
import { limitsView } from '../../fixtures/perps/dex-limits';
import { HOUR_MS, OI_AT, TO_HOUR, fullSnapshot, samplesBy, sampleRowsOf, syntheticTable } from '../../fixtures/perps/oi-inputs';
import { fillStatus } from '../../fixtures/perps/history-fill-inputs';
import type { HistoryFill } from '../../../src/contracts/perps/history-fill';

interface Harness {
  service: PerpsOiService;
  clock: { now: number };
  repository: { readOiSamples: jest.Mock };
  scheduler: { register: jest.Mock; peek: jest.Mock };
  copy: { current: { data: unknown; computedAt: string } | null };
  snapshot: { value: PerpsSnapshot | null };
  /** What the limits reader hands over: a view, null (no copy), or an error. */
  limits: { value: LimitsView | null | Error };
  fill: { value: HistoryFill };
}

async function harness(): Promise<Harness> {
  const clock = { now: OI_AT };
  const snapshot = { value: (await fullSnapshot()) as PerpsSnapshot | null };
  const copy: Harness['copy'] = { current: null };
  const limits: Harness['limits'] = { value: null };
  const fill = { value: fillStatus('oi', { state: 'off', marketsDone: 0, marketsTotal: 0 }) };
  const repository = { readOiSamples: jest.fn(async () => []) };
  const scheduler = {
    register: jest.fn(),
    peek: jest.fn(async () => (copy.current ? { ...copy.current, refreshEveryS: 300 } : null)),
  };
  const deps: OiDeps = {
    repository,
    scheduler: scheduler as unknown as OiDeps['scheduler'],
    snapshot: async () => snapshot.value,
    limits: async () => {
      if (limits.value instanceof Error) throw limits.value;
      return limits.value;
    },
    historyFill: async () => fill.value,
    now: () => clock.now,
  };
  return { service: new PerpsOiService(deps), clock, repository, scheduler, copy, snapshot, limits, fill };
}

const keep = (h: Harness, samples: unknown, at = OI_AT - 30_000): void => {
  h.copy.current = { data: samples, computedAt: new Date(at).toISOString() };
};
const samplesFor = (snapshot: PerpsSnapshot, readAtMs = OI_AT - 30_000): OiSamples =>
  samplesBy(
    snapshot.perps.rows.map((row) => ({ market: row.id, dex: row.dex ?? '', at: { [-1]: row.oiUsd, [-24]: (row.oiUsd ?? 0) / 1.1, [-168]: (row.oiUsd ?? 0) / 2 } })),
    TO_HOUR,
    readAtMs
  );
const dataOf = (answer: { json: string }) => perpsOiSchema.parse(JSON.parse(answer.json).data);

beforeEach(() => {
  delete process.env.PERPS_OI_ENABLED;
});

describe('what the scheduler keeps', () => {
  it('registers one view, every 5 minutes while the tab is open and every 30 minutes otherwise', async () => {
    const { service, scheduler } = await harness();
    service.registerDefaults();
    expect(scheduler.register).toHaveBeenCalledTimes(1);
    const def = scheduler.register.mock.calls[0][0];
    expect(def.key).toBe(OI_SAMPLES_VIEW_KEY);
    expect(def.cadence).toEqual({ activeS: OI_SAMPLES_ACTIVE_S, idleS: OI_SAMPLES_IDLE_S });
    expect([OI_SAMPLES_ACTIVE_S, OI_SAMPLES_IDLE_S]).toEqual([300, 1800]);
  });

  it('registers nothing with PERPS_OI_ENABLED=false, and serves nothing', async () => {
    process.env.PERPS_OI_ENABLED = 'false';
    const h = await harness();
    h.service.registerDefaults();
    expect(h.scheduler.register).not.toHaveBeenCalled();
    keep(h, samplesFor(h.snapshot.value!));
    expect(await h.service.get()).toBeNull();
  });

  it('reads the table once, at the look-back hours of the hour in progress, and stamps the copy with the moment it was read', async () => {
    const h = await harness();
    h.clock.now = Date.UTC(2026, 11, 8, 14, 37, 12);
    const toHour = Date.UTC(2026, 11, 8, 14);
    const table = syntheticTable(await fullSnapshot(), { days: 8, toHour });
    h.repository.readOiSamples.mockResolvedValue(sampleRowsOf(table, toHour));
    const samples = await h.service.compute();
    expect(h.repository.readOiSamples).toHaveBeenCalledTimes(1);
    expect(h.repository.readOiSamples).toHaveBeenCalledWith(oiSampleHours(toHour));
    expect(samples).toMatchObject({ readAtMs: h.clock.now, toHourMs: toHour });
    expect(samples.hours).toHaveLength(11);
    expect(samples.markets.length).toBeGreaterThan(300);
  });

  it('lets a failed read through, so the scheduler keeps the last copy', async () => {
    const h = await harness();
    h.repository.readOiSamples.mockRejectedValue(new Error('connection refused'));
    await expect(h.service.compute()).rejects.toThrow('connection refused');
  });
});

describe('serving the answer', () => {
  it('builds it from the snapshot and the last copy, as the contract says, and never reads the table', async () => {
    const h = await harness();
    keep(h, samplesFor(h.snapshot.value!));
    const answer = (await h.service.get())!;
    const data = dataOf(answer);
    expect(data).toMatchObject({ updatedAt: OI_AT, seq: h.snapshot.value!.seq });
    expect(data.ribbon.status).toBe('ok');
    expect(data.ribbon.data!.all.change24h.value).toBeCloseTo(1.1 - 1, 9);
    expect(data.ribbon.data!.all.change7d.value).toBeCloseTo(1, 9);
    expect(data.markets.data!.rows.find((row) => row.id === 'BTC')!.chg1h).toBeCloseTo(0, 12);
    expect(JSON.parse(answer.json).success).toBe(true);
    expect(answer.etag).toBe(`W/"perps-oi-${h.snapshot.value!.seq}.0-${OI_AT - 30_000}"`);
    expect(h.repository.readOiSamples).not.toHaveBeenCalled();
    expect(h.scheduler.peek.mock.calls[0][0].key).toBe(OI_SAMPLES_VIEW_KEY);
  });

  it('fills the limits block from the reader, moves the ETag with the copy and with its age, and keeps the old ETag form without one', async () => {
    const h = await harness();
    keep(h, samplesFor(h.snapshot.value as PerpsSnapshot));
    const without = (await h.service.get()) as SerializedAnswer;
    expect(without.etag).not.toMatch(/-l\d/);
    h.limits.value = limitsView(OI_AT - 60_000);
    const fresh = (await h.service.get()) as SerializedAnswer;
    expect(fresh.etag).toMatch(new RegExp(`-l${OI_AT - 60_000}"$`));
    expect(JSON.parse(fresh.json).data.limits).toMatchObject({ status: 'ok' });
    h.clock.now = OI_AT - 60_000 + PERPS_LIMITS_STALE_AFTER_MS + 1;
    keep(h, samplesFor(h.snapshot.value as PerpsSnapshot, h.clock.now - 30_000));
    const old = (await h.service.get()) as SerializedAnswer;
    expect(old.etag).toMatch(/-stale"$/);
    expect(JSON.parse(old.json).data.limits.status).toBe('stale');
  });

  it('says the limits are not read, and still answers, when the reader throws', async () => {
    const h = await harness();
    keep(h, samplesFor(h.snapshot.value as PerpsSnapshot));
    h.limits.value = new Error('redis down');
    const answer = (await h.service.get()) as SerializedAnswer;
    expect(JSON.parse(answer.json).data.limits).toMatchObject({ status: 'unavailable', data: null, reasons: ['OI_LIMITS_NOT_READ'] });
    expect(JSON.parse(answer.json).data.ribbon.status).toBe('ok');
  });

  it('serves the same object for the same snapshot and copy, and a new one when either changes', async () => {
    const h = await harness();
    keep(h, samplesFor(h.snapshot.value!));
    const first = (await h.service.get())!;
    expect(await h.service.get()).toBe(first);
    keep(h, samplesFor(h.snapshot.value!, OI_AT - 5_000), OI_AT - 5_000);
    const next = (await h.service.get())!;
    expect(next).not.toBe(first);
    expect(next.etag).not.toBe(first.etag);
    h.snapshot.value = { ...h.snapshot.value!, seq: h.snapshot.value!.seq + 1 };
    expect((await h.service.get())!.etag).toContain(`${h.snapshot.value.seq}.0`);
  });

  it('says the samples have no copy before the first one, and the live blocks are there', async () => {
    const h = await harness();
    const data = dataOf((await h.service.get())!);
    expect(data.concentration.status).toBe('ok');
    expect(data.movers).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.OI_SAMPLES_NO_COPY] });
    expect(data.ribbon).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.OI_SAMPLES_NO_COPY] });
    expect(data.windows['24h']).toEqual({ fromHourMs: null, nearest: false });
  });

  it('marks a copy older than two periods stale, in the answer and in its ETag', async () => {
    const h = await harness();
    keep(h, samplesFor(h.snapshot.value!, OI_AT - 11 * 60_000), OI_AT - 11 * 60_000);
    const answer = (await h.service.get())!;
    expect(dataOf(answer).ribbon.status).toBe('stale');
    expect(answer.etag).toMatch(/-stale"$/);
  });

  it('leaves out a copy that does not match its shape instead of failing, and says so once', async () => {
    const { logDeduplicator } = jest.requireMock('../../../src/utils/logDeduplicator') as { logDeduplicator: { warn: jest.Mock } };
    logDeduplicator.warn.mockClear();
    const h = await harness();
    keep(h, { markets: 'nope' });
    const data = dataOf((await h.service.get())!);
    expect(data.ribbon.reasons).toEqual([PERPS_REASON.OI_SAMPLES_NO_COPY]);
    await h.service.get();
    expect(logDeduplicator.warn).toHaveBeenCalledTimes(1);
  });

  it('answers null with no market snapshot: no block could say anything, and the samples alone make no answer', async () => {
    const h = await harness();
    keep(h, samplesFor(h.snapshot.value!));
    h.snapshot.value = null;
    expect(await h.service.get()).toBeNull();
    expect(h.scheduler.peek).not.toHaveBeenCalled();
  });

  it('shows an empty table as the history warming, not as zeros', async () => {
    const h = await harness();
    keep(h, samplesBy([]));
    const data = dataOf((await h.service.get())!);
    expect(data.markets.reasons).toContain(PERPS_REASON.OI_SAMPLES_WARMING);
    expect(data.markets.data!.rows.every((row) => row.chg24h === null)).toBe(true);
    expect(data.ribbon.data!.all.change24h).toEqual({ value: null, markets: 0 });
  });

  it('is partial, not zero, when the table is a few hours old: only the 1 h change exists', async () => {
    const h = await harness();
    const young = samplesBy(h.snapshot.value!.perps.rows.map((row) => ({ market: row.id, dex: row.dex ?? '', at: { [-1]: row.oiUsd } })), TO_HOUR, OI_AT - 30_000);
    keep(h, young);
    const data = dataOf((await h.service.get())!);
    expect(data.windows).toEqual({ '1h': { fromHourMs: TO_HOUR - HOUR_MS, nearest: false }, '24h': { fromHourMs: null, nearest: false }, '7d': { fromHourMs: null, nearest: false } });
    expect(data.ribbon).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.OI_SAMPLES_WARMING] });
    expect(data.ribbon.data!.all.change24h.value).toBeNull();
    expect(data.markets.data!.rows[0].chg1h).toBeCloseTo(0, 12);
  });
});

describe('the status of the start-up fill', () => {
  it('rides in the answer as it is, and the ETag moves with it', async () => {
    const h = await harness();
    keep(h, samplesFor(h.snapshot.value!));
    const off = (await h.service.get())!;
    expect(dataOf(off).historyFill).toMatchObject({ kind: 'oi', state: 'off', marketsDone: 0, marketsTotal: 0, depthDays: 8 });

    h.fill.value = fillStatus('oi');
    const running = (await h.service.get())!;
    expect(dataOf(running).historyFill).toEqual(fillStatus('oi'));
    expect(running.etag).not.toBe(off.etag);

    h.fill.value = fillStatus('oi', { state: 'failed', marketsFailed: 3 });
    expect(dataOf((await h.service.get())!).historyFill).toMatchObject({ state: 'failed', marketsFailed: 3 });
  });
});
