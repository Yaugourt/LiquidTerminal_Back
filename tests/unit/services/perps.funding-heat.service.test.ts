/**
 * The heat grid and the series of the Funding tab behind their services: the heat answer is read from the
 * scheduler's copy and never starts a query; the history is bounded by the market list, shared through a cache,
 * two reads at once, the last copy when no slot is free or a read fails. The table, the scheduler and Redis are fakes.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import {
  FUNDING_HEAT_ACTIVE_S,
  FUNDING_HEAT_MARKETS,
  FUNDING_HEAT_TIMEOUT_MS,
  FUNDING_HEAT_VIEW_KEY,
  FUNDING_HISTORY_DAYS,
  FUNDING_SERIES_KEEP_S,
  FUNDING_SERIES_TIMEOUT_MS,
  FUNDING_SERIES_TTL_S,
  fundingSeriesKey,
} from '../../../src/constants/perps.funding-history';
import { fundingSeriesCopySchema, perpsFundingHeatSchema, perpsFundingHistorySchema } from '../../../src/contracts/perps/funding-history';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { heatMarkets, hoursOf } from '../../../src/services/perps/perps.funding-history';
import { PerpsFundingHeatService, type FundingHeatDeps } from '../../../src/services/perps/perps.funding-heat.service';
import { PerpsFundingHistoryService, type FundingHistoryDeps } from '../../../src/services/perps/perps.funding-history.service';
import { windowStart } from '../../../src/services/perps/perps.market-hourly';
import { knownMarkets } from '../../../src/services/perps/perps.registry';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import {
  FUNDING_AT,
  HOUR_MS,
  LAST_CLOSED,
  fullSnapshot,
  gridRowsOf,
  marketHoursOfFunding,
  syntheticFundingTable,
  type FundingTable,
} from '../../fixtures/perps/funding-history-inputs';
import { fillStatus } from '../../fixtures/perps/history-fill-inputs';
import type { HistoryFill } from '../../../src/contracts/perps/history-fill';

beforeEach(() => {
  delete process.env.PERPS_FUNDING_ENABLED;
});

/** The 60 markets the grid takes, as a snapshot (the table is only made for them). */
const top60 = (snapshot: PerpsSnapshot): PerpsSnapshot => ({ ...snapshot, perps: { ...snapshot.perps, rows: heatMarkets(snapshot.perps).map((m) => snapshot.perps.rows.find((row) => row.id === m.id)!) } });
const tables = new Map<number, FundingTable>();

describe('PerpsFundingHeatService', () => {
  interface Harness {
    service: PerpsFundingHeatService;
    clock: { now: number };
    table: FundingTable;
    repository: { readFundingGrid: jest.Mock };
    scheduler: { register: jest.Mock; peek: jest.Mock };
    copy: { current: { data: unknown; computedAt: string } | null };
    snapshot: { value: PerpsSnapshot | null };
    fill: { value: HistoryFill };
  }

  async function harness(paidUntil = LAST_CLOSED): Promise<Harness> {
    const clock = { now: FUNDING_AT };
    const snapshot = { value: (await fullSnapshot()) as PerpsSnapshot | null };
    // Built once per `paidUntil`: 60 markets of 16 days are enough to fill the grid, and a table of 354 is slow to make.
    const table = tables.get(paidUntil) ?? syntheticFundingTable(top60(snapshot.value!), { days: 16, paidUntil });
    tables.set(paidUntil, table);
    const repository = { readFundingGrid: jest.fn(async (markets: string[], from: number, to: number) => gridRowsOf(table, markets, from, to)) };
    const copy: Harness['copy'] = { current: null };
    const scheduler = { register: jest.fn(), peek: jest.fn(async () => (copy.current ? { ...copy.current, refreshEveryS: FUNDING_HEAT_ACTIVE_S } : null)) };
    const fill = { value: fillStatus('funding', { state: 'off', marketsDone: 0, marketsTotal: 0 }) };
    const deps: FundingHeatDeps = { repository, scheduler: scheduler as unknown as FundingHeatDeps['scheduler'], snapshot: async () => snapshot.value, historyFill: async () => fill.value, now: () => clock.now };
    return { service: new PerpsFundingHeatService(deps), clock, table, repository, scheduler, copy, snapshot, fill };
  }

  const keep = async (h: Harness, at = FUNDING_AT - 60_000): Promise<void> => {
    const before = h.clock.now;
    h.clock.now = at;
    h.copy.current = { data: await h.service.compute(), computedAt: new Date(at).toISOString() };
    h.clock.now = before;
  };
  const dataOf = (answer: { json: string } | null) => perpsFundingHeatSchema.parse(JSON.parse(answer!.json).data);

  it('registers its view, hourly, only while the Funding page is on', async () => {
    const h = await harness();
    h.service.registerDefaults();
    expect(h.scheduler.register).toHaveBeenCalledTimes(1);
    const view = h.scheduler.register.mock.calls[0][0];
    expect(view.key).toBe(FUNDING_HEAT_VIEW_KEY);
    expect(view.cadence).toEqual({ activeS: 3600, idleS: 3600 });
    process.env.PERPS_FUNDING_ENABLED = 'false';
    h.scheduler.register.mockClear();
    h.service.registerDefaults();
    expect(h.scheduler.register).not.toHaveBeenCalled();
    expect(await h.service.get(14)).toBeNull();
  });

  it('computes one statement over the 60 largest markets and the 14 day window, with a time limit', async () => {
    const h = await harness();
    const view = await h.service.compute();
    expect(h.repository.readFundingGrid).toHaveBeenCalledTimes(1);
    const [markets, from, to, limits] = h.repository.readFundingGrid.mock.calls[0];
    expect(markets).toHaveLength(FUNDING_HEAT_MARKETS);
    expect(from).toBe(windowStart(LAST_CLOSED, hoursOf(14)));
    expect(to).toBe(LAST_CLOSED);
    expect(limits).toEqual({ timeoutMs: FUNDING_HEAT_TIMEOUT_MS });
    expect(view.markets).toHaveLength(FUNDING_HEAT_MARKETS);
    expect(view.hours).toBe(336);
  });

  it('throws, so the scheduler keeps its last value, when there is no market list or the table cannot be read', async () => {
    const h = await harness();
    h.snapshot.value = null;
    await expect(h.service.compute()).rejects.toThrow('No market list');
    h.snapshot.value = await fullSnapshot();
    h.repository.readFundingGrid.mockRejectedValue(new Error('statement timeout'));
    await expect(h.service.compute()).rejects.toThrow('statement timeout');
  });

  it('answers from the scheduler copy for both windows, without any read of the table', async () => {
    const h = await harness();
    await keep(h);
    h.repository.readFundingGrid.mockClear();
    const fourteen = dataOf(await h.service.get(14));
    const seven = dataOf(await h.service.get(7));
    expect(h.repository.readFundingGrid).not.toHaveBeenCalled();
    expect(h.scheduler.peek.mock.calls[0][0].key).toBe(FUNDING_HEAT_VIEW_KEY);
    expect(fourteen.grid).toMatchObject({ status: 'ok', reasons: [] });
    expect(fourteen.grid.data!.times).toHaveLength(336);
    expect(seven.grid.data!.times).toHaveLength(168);
    expect(seven.grid.data!.times).toEqual(fourteen.grid.data!.times.slice(-168));
    expect(fourteen.updatedAt).toBe(FUNDING_AT - 60_000);
  });

  it('is unavailable, with the reason, before the first copy, and its ETag does not move with the clock', async () => {
    const h = await harness();
    const first = await h.service.get(14);
    expect(dataOf(first).grid).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HEAT_NO_COPY] });
    expect(first!.etag).toBe('W/"perps-funding-heat-14-none"');
    h.clock.now += 60_000;
    expect((await h.service.get(14))!.etag).toBe(first!.etag);
  });

  it('carries the status of the start-up fill, and rebuilds its held answer when the status moves', async () => {
    const h = await harness();
    await keep(h);
    const off = (await h.service.get(14))!;
    expect(dataOf(off).historyFill).toMatchObject({ kind: 'funding', state: 'off', depthDays: 14 });
    h.fill.value = fillStatus('funding');
    const running = (await h.service.get(14))!;
    expect(dataOf(running).historyFill).toEqual(fillStatus('funding'));
    expect(running.etag).not.toBe(off.etag);
    expect((await h.service.get(14))!.etag).toBe(running.etag);
  });

  it('builds each answer once per copy: the same object and ETag until the copy changes', async () => {
    const h = await harness();
    await keep(h);
    const first = await h.service.get(14);
    expect(await h.service.get(14)).toBe(first);
    expect(first!.etag).toBe(`W/"perps-funding-heat-14-${FUNDING_AT - 60_000}"`);
    await keep(h, FUNDING_AT - 30_000);
    const next = await h.service.get(14);
    expect(next).not.toBe(first);
    expect(next!.etag).toBe(`W/"perps-funding-heat-14-${FUNDING_AT - 30_000}"`);
  });

  it('turns stale after two periods, with another ETag', async () => {
    const h = await harness();
    await keep(h);
    const fresh = await h.service.get(14);
    h.clock.now = FUNDING_AT - 60_000 + 2 * FUNDING_HEAT_ACTIVE_S * 1000 + 1;
    const stale = await h.service.get(14);
    expect(dataOf(stale).grid.status).toBe('stale');
    expect(stale!.etag).toBe(`${fresh!.etag.slice(0, -1)}-stale"`);
  });

  it('treats a copy that does not match its shape as no copy', async () => {
    const h = await harness();
    h.copy.current = { data: { nope: 1 }, computedAt: new Date(FUNDING_AT).toISOString() };
    expect(dataOf(await h.service.get(14)).grid.reasons).toEqual([PERPS_REASON.FUNDING_HEAT_NO_COPY]);
  });

  it('is partial, saying no paid rate is stored, while the paid reads are off (sampled rates only)', async () => {
    const h = await harness(0);
    await keep(h);
    expect(dataOf(await h.service.get(14)).grid).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.FUNDING_PAID_NOT_STORED] });
  });

  it('serializes the envelope of the other routes', async () => {
    const h = await harness();
    await keep(h);
    const body = JSON.parse((await h.service.get(14))!.json);
    expect(Object.keys(body)).toEqual(['success', 'data']);
    expect(body.success).toBe(true);
  });
});

describe('PerpsFundingHistoryService', () => {
  interface Harness {
    service: PerpsFundingHistoryService;
    clock: { now: number };
    store: Map<string, string>;
    repository: { readMarketHours: jest.Mock };
    cache: { get: jest.Mock; set: jest.Mock };
    known: { value: ReturnType<typeof knownMarkets> | null };
    table: FundingTable;
    fill: { value: HistoryFill };
  }

  async function harness(): Promise<Harness> {
    const clock = { now: FUNDING_AT };
    const store = new Map<string, string>();
    const snapshot = await fullSnapshot();
    const wanted = new Set(['BTC', 'ETH', 'xyz:SOXL']);
    const table = syntheticFundingTable({ ...snapshot, perps: { ...snapshot.perps, rows: snapshot.perps.rows.filter((row) => wanted.has(row.id)) } }, { days: 100, paidUntil: LAST_CLOSED });
    const repository = { readMarketHours: jest.fn(async (id: string, from: number, to: number) => marketHoursOfFunding(table, id, from, to)) };
    const cache = {
      get: jest.fn(async (key: string) => store.get(key) ?? null),
      set: jest.fn(async (key: string, value: string) => void store.set(key, value)),
    };
    const known = { value: knownMarkets(['BTC', 'ETH', 'xyz:SOXL'], []) as ReturnType<typeof knownMarkets> | null };
    const fill = { value: fillStatus('funding', { state: 'off', marketsDone: 0, marketsTotal: 0 }) };
    const deps: FundingHistoryDeps = { repository, known: async () => known.value, cache: cache as unknown as FundingHistoryDeps['cache'], historyFill: async () => fill.value, now: () => clock.now };
    return { service: new PerpsFundingHistoryService(deps), clock, store, repository, cache, known, table, fill };
  }

  const bodyOf = (result: Awaited<ReturnType<PerpsFundingHistoryService['get']>>) => {
    if (result.kind !== 'ok') throw new Error(`expected an answer, got ${result.kind}`);
    return perpsFundingHistorySchema.parse(JSON.parse(result.answer.json).data);
  };

  describe('the status of the start-up fill', () => {
    it('rides in the answer of a series as it is, and the ETag moves with it, without reading the table again', async () => {
      const h = await harness();
      const off = await h.service.get('BTC', 14);
      expect(bodyOf(off).historyFill).toMatchObject({ kind: 'funding', state: 'off', depthDays: 14 });
      h.fill.value = fillStatus('funding');
      const running = await h.service.get('BTC', 14);
      expect(bodyOf(running).historyFill).toEqual(fillStatus('funding'));
      expect(off.kind === 'ok' && running.kind === 'ok' && running.answer.etag !== off.answer.etag).toBe(true);
      expect(h.repository.readMarketHours).toHaveBeenCalledTimes(1);
    });
  });

  describe('the key space is bounded', () => {
    it('refuses a market that is not in the list before any cache key or read exists', async () => {
      const { service, repository, cache } = await harness();
      expect(await service.get('NOT-A-MARKET', 30)).toEqual({ kind: 'unknown' });
      expect(await service.get('xyz:OLD', 7)).toEqual({ kind: 'unknown' });
      expect(repository.readMarketHours).not.toHaveBeenCalled();
      expect(cache.get).not.toHaveBeenCalled();
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('says it is warming while there is no market list at all, and is unavailable when the page is off', async () => {
      const h = await harness();
      h.known.value = null;
      expect(await h.service.get('BTC', 30)).toEqual({ kind: 'warming' });
      process.env.PERPS_FUNDING_ENABLED = 'false';
      expect(await h.service.get('BTC', 30)).toEqual({ kind: 'unavailable' });
      expect(h.repository.readMarketHours).not.toHaveBeenCalled();
    });

    it('names a market as the list spells it, whatever the case, and two spellings share one copy', async () => {
      const h = await harness();
      const first = bodyOf(await h.service.get('XYZ:soxl', 30));
      await h.service.get('xyz:SOXL', 30);
      expect(first.market).toBe('xyz:SOXL');
      expect(h.repository.readMarketHours).toHaveBeenCalledTimes(1);
      expect([...h.store.keys()]).toEqual([fundingSeriesKey('xyz:SOXL', 30)]);
    });
  });

  describe('reading and keeping a series', () => {
    it.each(FUNDING_HISTORY_DAYS)('reads %s days up to the latest closed hour with a time limit and keeps the copy', async (days) => {
      const h = await harness();
      const answer = bodyOf(await h.service.get('BTC', days));
      expect(h.repository.readMarketHours).toHaveBeenCalledWith('BTC', windowStart(LAST_CLOSED, hoursOf(days)), LAST_CLOSED, { timeoutMs: FUNDING_SERIES_TIMEOUT_MS });
      expect(answer).toMatchObject({ market: 'BTC', days, updatedAt: FUNDING_AT });
      expect(answer.series.data!.times).toHaveLength(hoursOf(days));
      expect(answer.series.data!.times.at(-1)).toBe(LAST_CLOSED);
      const key = fundingSeriesKey('BTC', days);
      expect(fundingSeriesCopySchema.parse(JSON.parse(h.store.get(key)!))).toMatchObject({ computedAt: FUNDING_AT, toHourMs: LAST_CLOSED });
      expect(h.cache.set).toHaveBeenCalledWith(key, expect.any(String), FUNDING_SERIES_KEEP_S);
    });

    it('answers a table that holds 16 days over a 30 day window as partial, warming, with where it starts', async () => {
      const h = await harness();
      h.table.forEach((hours, id) => h.table.set(id, hours.filter((row) => row.hourMs > LAST_CLOSED - 16 * 24 * HOUR_MS)));
      const answer = bodyOf(await h.service.get('BTC', 30));
      expect(answer.series.status).toBe('partial');
      expect(answer.series.reasons).toContain(PERPS_REASON.FUNDING_HISTORY_WARMING);
      expect(answer.series.data!.coverage.firstHourMs).toBeGreaterThan(answer.series.data!.times[0]);
      expect(answer.series.data!.rates.slice(0, 200).every((rate) => rate === null)).toBe(true);
    });

    it('says warming, with no data and no zero, for an empty table', async () => {
      const h = await harness();
      h.repository.readMarketHours.mockResolvedValue([]);
      expect(bodyOf(await h.service.get('ETH', 7)).series).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.FUNDING_HISTORY_WARMING] });
    });

    it.each(FUNDING_HISTORY_DAYS)('serves the %s day copy without a read while it is younger than its TTL, and reads again after', async (days) => {
      const h = await harness();
      const ttlMs = FUNDING_SERIES_TTL_S[days] * 1000;
      await h.service.get('ETH', days);
      h.clock.now = FUNDING_AT + ttlMs - 1;
      await h.service.get('ETH', days);
      expect(h.repository.readMarketHours).toHaveBeenCalledTimes(1);
      h.clock.now = FUNDING_AT + ttlMs;
      await h.service.get('ETH', days);
      expect(h.repository.readMarketHours).toHaveBeenCalledTimes(2);
    });

    it('shares one read between concurrent requests for the same series', async () => {
      const h = await harness();
      let release: () => void = () => undefined;
      h.repository.readMarketHours.mockImplementation(() => new Promise((resolve) => void (release = () => resolve([]))));
      const pending = [h.service.get('BTC', 7), h.service.get('btc', 7), h.service.get('BTC', 7)];
      await new Promise((resolve) => setImmediate(resolve));
      release();
      expect((await Promise.all(pending)).map((r) => r.kind)).toEqual(['ok', 'ok', 'ok']);
      expect(h.repository.readMarketHours).toHaveBeenCalledTimes(1);
    });

    it('names the copy in the ETag, which moves when the series is read again', async () => {
      const h = await harness();
      const first = await h.service.get('BTC', 7);
      expect(first.kind === 'ok' && first.answer.etag).toBe(`W/"perps-funding-history-BTC-7-${FUNDING_AT}"`);
      h.clock.now = FUNDING_AT + 301_000;
      const next = await h.service.get('BTC', 7);
      expect(next.kind === 'ok' && next.answer.etag).toBe(`W/"perps-funding-history-BTC-7-${FUNDING_AT + 301_000}"`);
    });
  });

  describe('over the limit, or failing', () => {
    async function hold(h: Harness, markets: string[], days: 7 | 30 = 30): Promise<() => void> {
      const releases: Array<() => void> = [];
      h.repository.readMarketHours.mockImplementation(() => new Promise((resolve) => void releases.push(() => resolve([]))));
      for (const market of markets) void h.service.get(market, days);
      await new Promise((resolve) => setImmediate(resolve));
      return () => releases.forEach((release) => release());
    }

    it('runs two reads at once and refuses a third series that has no copy, without waiting for a slot', async () => {
      const h = await harness();
      const release = await hold(h, ['BTC', 'ETH']);
      expect(h.repository.readMarketHours).toHaveBeenCalledTimes(2);
      expect(await h.service.get('xyz:SOXL', 30)).toEqual({ kind: 'unavailable' });
      expect(h.repository.readMarketHours).toHaveBeenCalledTimes(2);
      release();
    });

    it('serves the last copy, with its age, when every slot is taken', async () => {
      const h = await harness();
      await h.service.get('xyz:SOXL', 7);
      h.clock.now = FUNDING_AT + 2_000_000;
      const release = await hold(h, ['BTC', 'ETH'], 30);
      const answer = bodyOf(await h.service.get('xyz:SOXL', 7));
      expect(answer.series).toMatchObject({ status: expect.stringMatching(/stale|partial/), readAt: FUNDING_AT });
      expect(answer.series.reasons).toContain(PERPS_REASON.FUNDING_SERIES_STALE);
      release();
    });

    it('serves the last copy when a read fails, and refuses with none', async () => {
      const h = await harness();
      h.repository.readMarketHours.mockRejectedValue(new Error('canceling statement due to statement timeout'));
      expect(await h.service.get('BTC', 7)).toEqual({ kind: 'unavailable' });
      h.repository.readMarketHours.mockImplementation(async (id: string, from: number, to: number) => marketHoursOfFunding(h.table, id, from, to));
      await h.service.get('BTC', 7);
      h.clock.now = FUNDING_AT + 400_000;
      h.repository.readMarketHours.mockRejectedValue(new Error('canceling statement due to statement timeout'));
      expect(bodyOf(await h.service.get('BTC', 7)).updatedAt).toBe(FUNDING_AT);
    });

    it('gives its slot back after a failure', async () => {
      const h = await harness();
      h.repository.readMarketHours.mockRejectedValue(new Error('boom'));
      await h.service.get('BTC', 7);
      await h.service.get('ETH', 7);
      await h.service.get('xyz:SOXL', 7);
      expect(h.repository.readMarketHours).toHaveBeenCalledTimes(3);
    });

    it('ignores a copy that does not have the expected shape', async () => {
      const h = await harness();
      h.store.set(fundingSeriesKey('BTC', 7), '{"nope":1}');
      h.store.set(fundingSeriesKey('ETH', 7), 'not json');
      expect((await h.service.get('BTC', 7)).kind).toBe('ok');
      expect(h.repository.readMarketHours).toHaveBeenCalledTimes(1);
    });
  });
});
