/**
 * The history of the Open interest tab: bounded by the market list before any key or read exists, shared
 * through a cache, one read at a time per series and two at once in all, the last copy when no slot is free or a
 * read fails. The table and Redis are fakes.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import { OI_HISTORY_HOURS, OI_HISTORY_KEEP_S, OI_HISTORY_TIMEOUT_MS, OI_HISTORY_TTL_S, oiHistoryMarketKey, oiHistoryScopeKey } from '../../../src/constants/perps.oi';
import { oiSeriesCopySchema, perpsOiHistorySchema } from '../../../src/contracts/perps/oi';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { windowStart } from '../../../src/services/perps/perps.market-hourly';
import { PerpsOiHistoryService, type OiHistoryDeps } from '../../../src/services/perps/perps.oi-history.service';
import { knownMarkets } from '../../../src/services/perps/perps.registry';
import { HOUR_MS, OI_AT, TO_HOUR, fullSnapshot, groupHoursOf, marketHoursOf, syntheticTable, type TableRow } from '../../fixtures/perps/oi-inputs';
import { fillStatus } from '../../fixtures/perps/history-fill-inputs';
import type { HistoryFill } from '../../../src/contracts/perps/history-fill';

const LAST = TO_HOUR - HOUR_MS;

interface Harness {
  service: PerpsOiHistoryService;
  clock: { now: number };
  store: Map<string, string>;
  repository: { readGroupHours: jest.Mock; readMarketHours: jest.Mock };
  cache: { get: jest.Mock; set: jest.Mock };
  known: { value: ReturnType<typeof knownMarkets> | null };
  table: TableRow[];
  fill: { value: HistoryFill };
}

async function harness(): Promise<Harness> {
  const clock = { now: OI_AT };
  const store = new Map<string, string>();
  const table = syntheticTable(await fullSnapshot(), { days: 8 });
  const repository = {
    readGroupHours: jest.fn(async (from: number, to: number) => groupHoursOf(table, from, to)),
    readMarketHours: jest.fn(async (id: string, from: number, to: number) => marketHoursOf(table, id, from, to)),
  };
  const cache = {
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => void store.set(key, value)),
  };
  const known = { value: knownMarkets(['BTC', 'ETH', 'xyz:SOXL'], []) as ReturnType<typeof knownMarkets> | null };
  const fill = { value: fillStatus('oi', { state: 'off', marketsDone: 0, marketsTotal: 0 }) };
  const deps: OiHistoryDeps = { repository, known: async () => known.value, cache: cache as unknown as OiHistoryDeps['cache'], historyFill: async () => fill.value, now: () => clock.now };
  return { service: new PerpsOiHistoryService(deps), clock, store, repository, cache, known, table, fill };
}

const bodyOf = (result: Awaited<ReturnType<PerpsOiHistoryService['get']>>) => {
  if (result.kind !== 'ok') throw new Error(`expected an answer, got ${result.kind}`);
  return perpsOiHistorySchema.parse(JSON.parse(result.answer.json).data);
};

beforeEach(() => {
  delete process.env.PERPS_OI_ENABLED;
});

describe('the key space is bounded', () => {
  it('refuses a market that is not in the list before any cache key or read exists', async () => {
    const { service, repository, cache } = await harness();
    expect(await service.get({ market: 'NOT-A-MARKET' }, 168)).toEqual({ kind: 'unknown' });
    expect(await service.get({ market: 'xyz:OLD' }, 24)).toEqual({ kind: 'unknown' });
    expect(repository.readMarketHours).not.toHaveBeenCalled();
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('says it is warming while there is no market list at all, and is unavailable when the page is off', async () => {
    const h = await harness();
    h.known.value = null;
    expect(await h.service.get({ market: 'BTC' }, 168)).toEqual({ kind: 'warming' });
    process.env.PERPS_OI_ENABLED = 'false';
    expect(await h.service.get({ scope: 'all' }, 168)).toEqual({ kind: 'unavailable' });
    expect(h.repository.readGroupHours).not.toHaveBeenCalled();
  });

  it('names a market as the list spells it, whatever the case, and two spellings share one copy', async () => {
    const h = await harness();
    const first = bodyOf(await h.service.get({ market: 'XYZ:soxl' }, 168));
    await h.service.get({ market: 'xyz:SOXL' }, 168);
    expect(first.market).toBe('xyz:SOXL');
    expect(h.repository.readMarketHours).toHaveBeenCalledTimes(1);
    expect(h.repository.readMarketHours.mock.calls[0][0]).toBe('xyz:SOXL');
    expect([...h.store.keys()]).toEqual([oiHistoryMarketKey('xyz:SOXL', 168)]);
  });
});

describe('the status of the start-up fill', () => {
  it('rides in the answer of a market and of a scope, and the ETag moves with it', async () => {
    const h = await harness();
    const off = await h.service.get({ market: 'BTC' }, 168);
    expect(bodyOf(off).historyFill).toMatchObject({ kind: 'oi', state: 'off', depthDays: 8 });

    h.fill.value = fillStatus('oi');
    const running = await h.service.get({ market: 'BTC' }, 168);
    expect(bodyOf(running).historyFill).toEqual(fillStatus('oi'));
    expect(off.kind === 'ok' && running.kind === 'ok' && running.answer.etag !== off.answer.etag).toBe(true);
    expect(bodyOf(await h.service.get({ scope: 'all' }, 168)).historyFill).toEqual(fillStatus('oi'));
    expect(h.repository.readMarketHours).toHaveBeenCalledTimes(1);
  });
});

describe('reading and keeping a series', () => {
  it('reads the window up to the latest closed hour with a time limit, keeps the copy, and answers as the contract says', async () => {
    const h = await harness();
    const answer = bodyOf(await h.service.get({ market: 'BTC' }, 168));
    expect(h.repository.readMarketHours).toHaveBeenCalledWith('BTC', windowStart(LAST, 168), LAST, { timeoutMs: OI_HISTORY_TIMEOUT_MS });
    expect(answer).toMatchObject({ scope: null, market: 'BTC', hours: 168, updatedAt: OI_AT });
    expect(answer.series.data!.times[167]).toBe(LAST);
    expect(answer.series.data!.oiUnits).not.toBeNull();
    const key = oiHistoryMarketKey('BTC', 168);
    expect(oiSeriesCopySchema.parse(JSON.parse(h.store.get(key)!))).toMatchObject({ computedAt: OI_AT, toHourMs: LAST });
    expect(h.cache.set).toHaveBeenCalledWith(key, expect.any(String), OI_HISTORY_KEEP_S);
  });

  it('reads the three perimeters of a window in one statement and keeps all three', async () => {
    const h = await harness();
    const all = bodyOf(await h.service.get({ scope: 'all' }, 168));
    expect(h.repository.readGroupHours).toHaveBeenCalledTimes(1);
    expect(h.repository.readGroupHours).toHaveBeenCalledWith(windowStart(LAST, 168), LAST, { timeoutMs: OI_HISTORY_TIMEOUT_MS });
    expect([...h.store.keys()].sort()).toEqual((['all', 'hip3', 'native'] as const).map((scope) => oiHistoryScopeKey(scope, 168)).sort());
    const native = bodyOf(await h.service.get({ scope: 'native' }, 168));
    const hip3 = bodyOf(await h.service.get({ scope: 'hip3' }, 168));
    expect(h.repository.readGroupHours).toHaveBeenCalledTimes(1);
    const sum = (a: number | null, b: number | null) => (a ?? 0) + (b ?? 0);
    expect(sum(native.series.data!.oiUsd[100], hip3.series.data!.oiUsd[100])).toBeCloseTo(all.series.data!.oiUsd[100] as number, 1);
    expect(all.series.data!.markets![100]).toBe(native.series.data!.markets![100] + hip3.series.data!.markets![100]);
    expect(all.series.data!.oiUnits).toBeNull();
  });

  it('answers a table that holds 8 days over a 30 day window as partial, warming, with where it starts', async () => {
    const h = await harness();
    const answer = bodyOf(await h.service.get({ scope: 'all' }, 720));
    expect(answer.series).toMatchObject({ status: 'partial' });
    expect(answer.series.reasons).toContain(PERPS_REASON.OI_HISTORY_WARMING);
    expect(answer.series.data!.coverage.firstHourMs).toBe(TO_HOUR - (8 * 24 - 1) * HOUR_MS);
    expect(answer.series.data!.oiUsd.slice(0, 500).every((value) => value === null)).toBe(true);
  });

  it('says warming, with no data and no zero, for an empty table', async () => {
    const h = await harness();
    h.repository.readGroupHours.mockResolvedValue([]);
    h.repository.readMarketHours.mockResolvedValue([]);
    expect(bodyOf(await h.service.get({ scope: 'hip3' }, 24)).series).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.OI_HISTORY_WARMING] });
    expect(bodyOf(await h.service.get({ market: 'ETH' }, 24)).series.status).toBe('unavailable');
  });

  it.each(OI_HISTORY_HOURS)('serves the %s h copy without a read while it is younger than its TTL, and reads again after', async (hours) => {
    const h = await harness();
    const ttlMs = OI_HISTORY_TTL_S[hours] * 1000;
    await h.service.get({ market: 'ETH' }, hours);
    h.clock.now = OI_AT + ttlMs - 1;
    await h.service.get({ market: 'ETH' }, hours);
    expect(h.repository.readMarketHours).toHaveBeenCalledTimes(1);
    h.clock.now = OI_AT + ttlMs;
    await h.service.get({ market: 'ETH' }, hours);
    expect(h.repository.readMarketHours).toHaveBeenCalledTimes(2);
  });

  it('shares one read between concurrent requests for the same series, and one per window for the perimeters', async () => {
    const h = await harness();
    let release: () => void = () => undefined;
    h.repository.readGroupHours.mockImplementation(() => new Promise((resolve) => { release = () => resolve(groupHoursOf(h.table, 0, Infinity)); }));
    const pending = [h.service.get({ scope: 'all' }, 24), h.service.get({ scope: 'native' }, 24), h.service.get({ scope: 'all' }, 24)];
    await new Promise((resolve) => setImmediate(resolve));
    release();
    expect((await Promise.all(pending)).map((r) => r.kind)).toEqual(['ok', 'ok', 'ok']);
    expect(h.repository.readGroupHours).toHaveBeenCalledTimes(1);
  });

  it('names the copy in the ETag, which moves when the series is read again', async () => {
    const h = await harness();
    const first = await h.service.get({ scope: 'all' }, 24);
    expect(first.kind === 'ok' && first.answer.etag).toBe(`W/"perps-oi-history-scope-all-24-${OI_AT}"`);
    h.clock.now = OI_AT + 301_000;
    const next = await h.service.get({ scope: 'all' }, 24);
    expect(next.kind === 'ok' && next.answer.etag).toBe(`W/"perps-oi-history-scope-all-24-${OI_AT + 301_000}"`);
  });
});

describe('over the limit, or failing', () => {
  /** Holds reads open on distinct markets. */
  async function hold(h: Harness, markets: string[], hours: 24 | 168 = 168): Promise<() => void> {
    const releases: Array<() => void> = [];
    h.repository.readMarketHours.mockImplementation(() => new Promise((resolve) => { releases.push(() => resolve([])); }));
    for (const market of markets) void h.service.get({ market }, hours);
    await new Promise((resolve) => setImmediate(resolve));
    return () => releases.forEach((release) => release());
  }

  it('runs two reads at once and refuses a third series that has no copy, without waiting for a slot', async () => {
    const h = await harness();
    const release = await hold(h, ['BTC', 'ETH']);
    expect(h.repository.readMarketHours).toHaveBeenCalledTimes(2);
    expect(await h.service.get({ market: 'xyz:SOXL' }, 168)).toEqual({ kind: 'unavailable' });
    expect(h.repository.readMarketHours).toHaveBeenCalledTimes(2);
    release();
  });

  it('serves the last copy, with its age, when every slot is taken', async () => {
    const h = await harness();
    await h.service.get({ market: 'xyz:SOXL' }, 24);
    h.clock.now = OI_AT + 2_000_000;
    const release = await hold(h, ['BTC', 'ETH']);
    const answer = bodyOf(await h.service.get({ market: 'xyz:SOXL' }, 24));
    expect(answer.series).toMatchObject({ status: 'stale', readAt: OI_AT });
    release();
  });

  it('serves the last copy when a read fails, and refuses with none', async () => {
    const h = await harness();
    h.repository.readGroupHours.mockRejectedValue(new Error('canceling statement due to statement timeout'));
    expect(await h.service.get({ scope: 'all' }, 24)).toEqual({ kind: 'unavailable' });
    h.repository.readGroupHours.mockImplementation(async (from: number, to: number) => groupHoursOf(h.table, from, to));
    await h.service.get({ scope: 'all' }, 24);
    h.clock.now = OI_AT + 400_000;
    h.repository.readGroupHours.mockRejectedValue(new Error('canceling statement due to statement timeout'));
    expect(bodyOf(await h.service.get({ scope: 'all' }, 24)).updatedAt).toBe(OI_AT);
  });

  it('gives its slot back after a failure', async () => {
    const h = await harness();
    h.repository.readMarketHours.mockRejectedValue(new Error('boom'));
    await h.service.get({ market: 'BTC' }, 24);
    await h.service.get({ market: 'ETH' }, 24);
    await h.service.get({ market: 'xyz:SOXL' }, 24);
    expect(h.repository.readMarketHours).toHaveBeenCalledTimes(3);
  });

  it('ignores a copy that does not have the expected shape', async () => {
    const h = await harness();
    h.store.set(oiHistoryScopeKey('all', 24), '{"nope":1}');
    h.store.set(oiHistoryScopeKey('native', 24), 'not json');
    expect((await h.service.get({ scope: 'all' }, 24)).kind).toBe('ok');
    expect(h.repository.readGroupHours).toHaveBeenCalledTimes(1);
  });
});
