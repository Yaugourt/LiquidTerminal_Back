/**
 * The Funding tab's service: what the scheduler keeps (one view over the hourly table), how an answer is built
 * from the last copy and the snapshot and kept once per copy, and that a request never reads the table.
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

import { FUNDING_HISTORY_ACTIVE_S, FUNDING_HISTORY_IDLE_S, FUNDING_HISTORY_VIEW_KEY } from '../../../src/constants/perps.funding';
import { perpsFundingSchema, type FundingDigest } from '../../../src/contracts/perps/funding';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { PerpsFundingService, type FundingDeps } from '../../../src/services/perps/perps.funding.service';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { FUNDING_AT, digestOf, fullSnapshot, fullyCovered, hourOf } from '../../fixtures/perps/funding-inputs';
import { fillStatus } from '../../fixtures/perps/history-fill-inputs';
import type { HistoryFill } from '../../../src/contracts/perps/history-fill';

interface Harness {
  service: PerpsFundingService;
  clock: { now: number };
  repository: { readFundingDigest: jest.Mock };
  scheduler: { register: jest.Mock; peek: jest.Mock };
  copy: { current: { data: unknown; computedAt: string } | null };
  snapshot: { value: PerpsSnapshot | null };
  fill: { value: HistoryFill };
}

async function harness(): Promise<Harness> {
  const clock = { now: FUNDING_AT };
  const snapshot = { value: (await fullSnapshot()) as PerpsSnapshot | null };
  const copy: Harness['copy'] = { current: null };
  const fill = { value: fillStatus('funding', { state: 'off', marketsDone: 0, marketsTotal: 0 }) };
  const repository = { readFundingDigest: jest.fn(async () => [fullyCovered('BTC', 'paid')]) };
  const scheduler = {
    register: jest.fn(),
    peek: jest.fn(async () => (copy.current ? { ...copy.current, refreshEveryS: 300 } : null)),
  };
  const deps: FundingDeps = {
    repository,
    scheduler: scheduler as unknown as FundingDeps['scheduler'],
    snapshot: async () => snapshot.value,
    historyFill: async () => fill.value,
    now: () => clock.now,
  };
  return { service: new PerpsFundingService(deps), clock, repository, scheduler, copy, snapshot, fill };
}

const keep = (h: Harness, digest: unknown, at = FUNDING_AT - 30_000): void => {
  h.copy.current = { data: digest, computedAt: new Date(at).toISOString() };
};
const digestFor = (snapshot: PerpsSnapshot, readAtMs = FUNDING_AT - 30_000): FundingDigest =>
  digestOf(snapshot.perps.rows.map((row) => fullyCovered(row.id, 'paid', { rate: row.fundingRate ?? 0 })), readAtMs);
const dataOf = (answer: { json: string }) => perpsFundingSchema.parse(JSON.parse(answer.json).data);

beforeEach(() => {
  delete process.env.PERPS_FUNDING_ENABLED;
});

describe('what the scheduler keeps', () => {
  it('registers one view, every 5 minutes while the tab is open and every 30 minutes otherwise', async () => {
    const { service, scheduler } = await harness();
    service.registerDefaults();
    expect(scheduler.register).toHaveBeenCalledTimes(1);
    const def = scheduler.register.mock.calls[0][0];
    expect(def.key).toBe(FUNDING_HISTORY_VIEW_KEY);
    expect(def.cadence).toEqual({ activeS: FUNDING_HISTORY_ACTIVE_S, idleS: FUNDING_HISTORY_IDLE_S });
    expect([FUNDING_HISTORY_ACTIVE_S, FUNDING_HISTORY_IDLE_S]).toEqual([300, 1800]);
  });

  it('registers nothing with PERPS_FUNDING_ENABLED=false, and serves nothing', async () => {
    process.env.PERPS_FUNDING_ENABLED = 'false';
    const h = await harness();
    h.service.registerDefaults();
    expect(h.scheduler.register).not.toHaveBeenCalled();
    keep(h, digestFor(h.snapshot.value!));
    expect(await h.service.get()).toBeNull();
  });

  it('reads the table once for the hour in progress and stamps the copy with the moment it was read', async () => {
    const h = await harness();
    h.clock.now = Date.UTC(2026, 11, 8, 14, 37, 12);
    const digest = await h.service.compute();
    expect(h.repository.readFundingDigest).toHaveBeenCalledTimes(1);
    expect(h.repository.readFundingDigest).toHaveBeenCalledWith(Date.UTC(2026, 11, 8, 14));
    expect(digest).toMatchObject({ readAtMs: h.clock.now, toHourMs: Date.UTC(2026, 11, 8, 14) });
    expect(digest.markets).toHaveLength(1);
    expect(hourOf(h.clock.now)).toBe(digest.toHourMs);
  });

  it('lets a failed read through, so the scheduler keeps the last copy', async () => {
    const h = await harness();
    h.repository.readFundingDigest.mockRejectedValue(new Error('connection refused'));
    await expect(h.service.compute()).rejects.toThrow('connection refused');
  });
});

describe('serving the answer', () => {
  it('builds it from the snapshot and the last copy, as the contract says, and never reads the table', async () => {
    const h = await harness();
    keep(h, digestFor(h.snapshot.value!));
    const answer = (await h.service.get())!;
    const data = dataOf(answer);
    expect(data).toMatchObject({ updatedAt: FUNDING_AT, seq: h.snapshot.value!.seq });
    expect(data.averages.status).toBe('ok');
    expect(JSON.parse(answer.json).success).toBe(true);
    expect(answer.etag).toBe(`W/"perps-funding-${h.snapshot.value!.seq}.0-${FUNDING_AT - 30_000}"`);
    expect(h.repository.readFundingDigest).not.toHaveBeenCalled();
    expect(h.scheduler.peek.mock.calls[0][0].key).toBe(FUNDING_HISTORY_VIEW_KEY);
  });

  it('serves the same object for the same snapshot and copy, and a new one when either changes', async () => {
    const h = await harness();
    keep(h, digestFor(h.snapshot.value!));
    const first = (await h.service.get())!;
    expect(await h.service.get()).toBe(first);
    keep(h, digestFor(h.snapshot.value!, FUNDING_AT - 5_000), FUNDING_AT - 5_000);
    const next = (await h.service.get())!;
    expect(next).not.toBe(first);
    expect(next.etag).not.toBe(first.etag);
    h.snapshot.value = { ...h.snapshot.value!, seq: h.snapshot.value!.seq + 1 };
    expect((await h.service.get())!.etag).toContain(`${h.snapshot.value.seq}.0`);
  });

  it('says warming for the history before the first copy, and the live blocks are there', async () => {
    const h = await harness();
    const data = dataOf((await h.service.get())!);
    expect(data.headline.status).toBe('ok');
    expect(data.averages).toMatchObject({ status: 'unavailable', reasons: [PERPS_REASON.FUNDING_HISTORY_NO_COPY] });
  });

  it('marks a copy older than two periods stale, in the answer and in its ETag', async () => {
    const h = await harness();
    keep(h, digestFor(h.snapshot.value!, FUNDING_AT - 11 * 60_000), FUNDING_AT - 11 * 60_000);
    const answer = (await h.service.get())!;
    expect(dataOf(answer).averages.status).toBe('stale');
    expect(answer.etag).toMatch(/-stale"$/);
  });

  it('leaves out a copy that does not match its shape instead of failing, and says so once', async () => {
    const { logDeduplicator } = jest.requireMock('../../../src/utils/logDeduplicator') as { logDeduplicator: { warn: jest.Mock } };
    logDeduplicator.warn.mockClear();
    const h = await harness();
    keep(h, { markets: 'nope' });
    const data = dataOf((await h.service.get())!);
    expect(data.averages.reasons).toEqual([PERPS_REASON.FUNDING_HISTORY_NO_COPY]);
    await h.service.get();
    expect(logDeduplicator.warn).toHaveBeenCalledTimes(1);
  });

  it('answers null with no market snapshot: no block could say anything, and the history alone makes no answer', async () => {
    const h = await harness();
    keep(h, digestFor(h.snapshot.value!));
    h.snapshot.value = null;
    expect(await h.service.get()).toBeNull();
    expect(h.scheduler.peek).not.toHaveBeenCalled();
  });

  it('shows an empty table as the history warming, not as zeros', async () => {
    const h = await harness();
    keep(h, digestOf([]));
    const data = dataOf((await h.service.get())!);
    expect(data.flips).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HISTORY_WARMING] });
  });
});

describe('the status of the start-up fill', () => {
  it('rides in the answer as it is, and the ETag moves with it', async () => {
    const h = await harness();
    keep(h, digestFor(h.snapshot.value!));
    const off = (await h.service.get())!;
    expect(dataOf(off).historyFill).toMatchObject({ kind: 'funding', state: 'off', marketsDone: 0, marketsTotal: 0, depthDays: 14 });

    h.fill.value = fillStatus('funding');
    const running = (await h.service.get())!;
    expect(dataOf(running).historyFill).toEqual(fillStatus('funding'));
    expect(running.etag).not.toBe(off.etag);

    h.fill.value = fillStatus('funding', { marketsDone: 213 });
    expect((await h.service.get())!.etag).not.toBe(running.etag);

    h.fill.value = fillStatus('funding', { state: 'done', marketsDone: 371 });
    expect(dataOf((await h.service.get())!).historyFill.state).toBe('done');
  });
});
