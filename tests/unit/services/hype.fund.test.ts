import { FUND_HISTORY_MAX_FAILURES, fundHistoryCredits } from '../../../src/constants/hype';
import type { UserFillsPage } from '../../../src/clients/hypedexer/rest/fills/user-fills-window.client';
import { DAY_MS, dayOf, msOfDay } from '../../../src/services/hype/hype.days';
import { addTodayFills, executionsWindow, foldFundDay, medianOfHistogram, readFundFills, type FundDayRow } from '../../../src/services/hype/hype.fund';
import { HypeFundDaysService, type FundDaysDeps } from '../../../src/services/hype/hype.fund-days.service';
import { HypeFundHistoryService, type FundHistoryDeps } from '../../../src/services/hype/hype.fund-history.service';
import { readAllPages } from '../../../src/services/hype/hype.fund-read';
import { historyDays, historyState } from '../../../src/services/hype/hype.history';
import { fundDaysEnabled, fundHistoryEnabled, fundHistoryFrom } from '../../../src/services/hype/hype.switches';

jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const COINS = new Set(['@107', '@207']);
const NO_HASH = `0x${'0'.repeat(64)}`;
/** Rows as HypeDexer serves them: the shape of 22 Mar 2025 (no trade id) and of a recent day. */
const old = (time: string, over: object = {}) => ({ coin: '@107', px: 16.056, sz: 0.77, side: 'B', startPosition: 17880276.3, time, tid: 0, oid: 81255197859, hash: NO_HASH, ...over });
const recent = (time: number, tid: number, over: object = {}) => ({ coin: '@107', px: '60', sz: '2', side: 'B', time, tid, hash: NO_HASH, ...over });
const D = '2026-12-10';
const T = msOfDay(D);
const NOW = Date.UTC(2026, 11, 22, 10);
const lock = (async (_key: string, _ttl: number, run: () => Promise<void>) => {
  await run();
  return true;
}) as FundDaysDeps['lock'];

describe('fund fills', () => {
  it('keeps buys of HYPE on any of its pairs, both spellings of the side, and reads times without a zone as UTC', () => {
    const fills = readFundFills([recent(T, 1), recent(T, 2, { coin: '@207' }), recent(T, 3, { side: 'A' }), recent(T, 4, { coin: 'BTC' }), old('2024-12-03T01:34:47.249000', { side: 'Buy', tid: 5 })], COINS);
    expect(fills.map((f) => f.id)).toEqual(['1', '2', '5']);
    expect(fills[2].time).toBe(Date.UTC(2024, 11, 3, 1, 34, 47, 249));
  });

  it('an empty hash with a trade id is an execution like another; no trade id is never in a total', () => {
    const day = '2025-03-22';
    const rows = [old('2025-03-22T12:53:22.146000'), old('2025-03-22T12:53:22.146000'), old('2025-03-22T12:53:43.614000', { startPosition: 17880277.07 }), recent(msOfDay(day) + 1, 9)];
    const f = foldFundDay(day, readFundFills(rows, COINS));
    expect(f).toMatchObject({ fills: 1, hype: 2, usd: 120, duplicates: 1, unverified: { fills: 2, hype: 1.54 } });
  });

  it('counts an execution read twice once and says it, and leaves the other days out', () => {
    const f = foldFundDay(D, readFundFills([recent(T, 1), recent(T, 1), recent(T + 3_600_000, 2), recent(T - 1, 3), recent(T + DAY_MS, 4)], COINS));
    expect(f).toMatchObject({ fills: 2, hype: 4, usd: 240, duplicates: 1, firstFillAt: T, lastFillAt: T + 3_600_000 });
    expect(f.detail.hours[1]).toEqual([2, 120, 1]);
    expect(f.detail.gaps).toEqual([[3_600_000, 1]]);
  });

  it('pages without losing nor doubling the rows of a boundary millisecond', async () => {
    const all = [1, 2, 3, 3, 3, 4, 5, 5].map((time, i) => ({ time, i }));
    const got = await readAllPages(0, 4, 10, async (from) => all.filter((r) => r.time >= from).slice(0, 4), (r) => r.time);
    expect(got.map((r) => r.i)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    await expect(readAllPages(7, 2, 10, async () => [{ time: 7 }, { time: 7 }], (r) => r.time)).rejects.toThrow('one millisecond');
    await expect(readAllPages(0, 1, 3, async (from) => [{ time: from + 1 }], (r) => r.time)).rejects.toThrow('More than 3 pages');
  });

  it('medians of histograms, and gaps counted across midnight only between two read days', () => {
    expect(medianOfHistogram([[1, 1], [2, 1], [9, 2]])).toBe(5.5);
    expect(medianOfHistogram([])).toBeNull();
    const row = (day: string, at: number): FundDayRow => ({ ...foldFundDay(day, readFundFills([recent(msOfDay(day) + at, 1)], COINS)), complete: true, source: 'hyperliquid', readAt: 0, credits: 0 });
    const w = executionsWindow([row('2026-12-08', DAY_MS - 10), row('2026-12-09', 5), row('2026-12-11', 0)], '2026-12-11', 7);
    expect(w).toMatchObject({ daysRead: 3, daysExpected: 7, fills: 3, longestPauseMs: 15, medianSizeHype: 2 });
  });

  it('adds only the new executions of the running day and starts again at midnight', () => {
    const one = addTodayFills(null, D, readFundFills([recent(T + 5, 1)], COINS));
    const two = addTodayFills(one, D, readFundFills([recent(T + 5, 1), recent(T + 9, 2)], COINS));
    expect(two.fills.map((f) => f[3])).toEqual(['1', '2']);
    expect(addTodayFills(two, '2026-12-11', []).fills).toEqual([]);
  });
});

describe('daily job', () => {
  /** Hyperliquid with one fill every 6 hours from `oldest` on. */
  const make = (oldest: number, over: Partial<FundDaysDeps> = {}) => {
    const saved: FundDayRow[] = [];
    const all = Array.from({ length: 200 }, (_, i) => recent(oldest + i * 6 * 3_600_000, i + 1)).filter((f) => f.time < NOW);
    const fillsByTime = jest.fn(async (_user: string, from: number, to: number) => all.filter((f) => f.time >= from && f.time <= to));
    const deps: FundDaysDeps = {
      repository: { save: async (row) => (saved.push(row), true), storedDays: async () => saved.map(({ day, complete, source }) => ({ day, complete, source })) },
      client: { fillsByTime },
      coins: async () => COINS,
      lock,
      hasRoom: () => true,
      wait: async () => undefined,
      enabled: () => true,
      now: () => NOW,
      ...over,
    };
    return { service: new HypeFundDaysService(deps), saved, fillsByTime };
  };

  it('reads one day a look, the oldest reachable first, the day the reach cuts as incomplete, then nothing at all', async () => {
    const { service, saved, fillsByTime } = make(Date.UTC(2026, 11, 18, 6));
    for (let i = 0; i < 4; i++) await service.step();
    expect(saved.map((r) => [r.day, r.complete, r.fills])).toEqual([
      ['2026-12-18', false, 3],
      ['2026-12-19', true, 4],
      ['2026-12-20', true, 4],
      ['2026-12-21', true, 4],
    ]);
    await service.step();
    const calls = fillsByTime.mock.calls.length;
    expect(await service.step()).toBeNull();
    expect(fillsByTime.mock.calls.length).toBe(calls);
  });

  it('does not store a day whole when its start was lost while it was read', async () => {
    let reads = 0;
    const { service, saved } = make(0, {
      client: {
        // The horizon is before the day when asked first; once the day is read, nothing older is left.
        fillsByTime: async (_u, from) => {
          reads++;
          if (reads === 1) return [recent(Date.UTC(2026, 11, 20, 23), 1)];
          return from === msOfDay('2026-12-21') ? [recent(msOfDay('2026-12-21') + 9, 2)] : reads > 3 ? [recent(msOfDay('2026-12-21') + 9, 2)] : [];
        },
      },
      repository: { save: async (row) => (saved.push(row), true), storedDays: async () => [{ day: '2026-12-20', complete: true, source: 'hyperliquid' }] },
    });
    await service.step();
    expect(saved).toMatchObject([{ day: '2026-12-21', complete: false }]);
  });

  it('waits for room before each page and still stores the day; gives up without storing when room never comes', async () => {
    let looks = 0;
    const wait = jest.fn(async () => undefined);
    // Room at the look, then one page out of two finds none at first.
    const slow = make(Date.UTC(2026, 11, 18, 6), { hasRoom: () => looks++ % 2 === 0, wait });
    expect(await slow.service.step()).toBe('2026-12-18');
    expect(wait).toHaveBeenCalled();
    let first = true;
    const never = make(Date.UTC(2026, 11, 18, 6), { hasRoom: () => first && !(first = false), wait });
    expect(await never.service.step()).toBeNull();
    expect(never.fillsByTime).not.toHaveBeenCalled();
    expect(never.saved).toEqual([]);
  });

  it('waits when the weight has no room, does nothing when off, and never throws', async () => {
    for (const over of [{ hasRoom: () => false }, { enabled: () => false }]) {
      const { service, fillsByTime } = make(Date.UTC(2026, 11, 18), over);
      expect(await service.step()).toBeNull();
      expect(fillsByTime).not.toHaveBeenCalled();
    }
    const { service, saved } = make(0, { client: { fillsByTime: async () => Promise.reject(new Error('down')) } });
    expect(await service.step()).toBeNull();
    expect(saved).toEqual([]);
  });
});

describe('one-time history fill', () => {
  const free = { day: '2026-12-04', complete: true, source: 'hyperliquid' as const };
  const make = (over: Partial<FundHistoryDeps> = {}, answer?: (start: number) => UserFillsPage) => {
    const saved: FundDayRow[] = [];
    const page = jest.fn(async (_a: string, start: number) => (answer ? answer(start) : { rows: [recent(start + 1, 1), recent(start + 2, 2)], total: 2 }));
    const deps: FundHistoryDeps = {
      repository: {
        save: async (row) => (saved.push(row), true),
        storedDays: async () => [...saved.map(({ day, complete, source }) => ({ day, complete, source })), free].sort((a, b) => (a.day < b.day ? -1 : 1)),
        creditsSpent: async () => saved.reduce((n, r) => n + r.credits, 0),
      },
      page,
      coins: async () => COINS,
      lock,
      enabled: () => true,
      from: () => '2026-12-02',
      maxCredits: () => 1_000,
      now: () => NOW,
      ...over,
    };
    return { service: new HypeFundHistoryService(deps), saved, page };
  };

  it('is off by default: the word true alone switches it on, and off it reads nothing', async () => {
    delete process.env.HYPE_BUYBACKS_HISTORY_ENABLED;
    expect(fundHistoryEnabled()).toBe(false);
    process.env.HYPE_BUYBACKS_HISTORY_ENABLED = '1';
    expect(fundHistoryEnabled()).toBe(false);
    process.env.HYPE_BUYBACKS_HISTORY_ENABLED = 'true';
    expect(fundHistoryEnabled()).toBe(true);
    process.env.HYPE_ENABLED = 'false';
    expect([fundHistoryEnabled(), fundDaysEnabled()]).toEqual([false, false]);
    delete process.env.HYPE_ENABLED;
    delete process.env.HYPE_BUYBACKS_HISTORY_ENABLED;
    process.env.HYPE_BUYBACKS_HISTORY_FROM = '2025-02-31';
    expect(fundHistoryFrom()).toBe('2025-03-22');
    process.env.HYPE_BUYBACKS_HISTORY_FROM = '2024-12-03';
    expect(fundHistoryFrom()).toBe('2024-12-03');
    delete process.env.HYPE_BUYBACKS_HISTORY_FROM;
    const { service, page } = make({ enabled: () => false });
    service.startPolling();
    expect(await service.step()).toBe('over');
    expect(page).not.toHaveBeenCalled();
  });

  it('reads the days before the first free one, newest first, once each, and resumes from what is stored', async () => {
    const { service, saved, page } = make();
    expect([await service.step(), await service.step(), await service.step()]).toEqual(['2026-12-03', '2026-12-02', 'over']);
    expect(saved.map((r) => [r.day, r.complete, r.credits])).toEqual([
      ['2026-12-03', true, 3],
      ['2026-12-02', true, 3],
    ]);
    expect(page).toHaveBeenCalledTimes(2);
  });

  it('waits for the daily job to have one whole day, so it never pays for a free one', () => {
    expect(historyDays([], '2025-03-22', NOW)).toEqual([]);
    expect(historyState([], true, '2025-03-22', NOW).state).toBe('running');
    expect(historyDays([free], '2026-12-04', NOW)).toEqual([]);
    expect(historyDays([free], '2026-12-05', NOW)).toEqual([]);
    expect(historyState([free], false, 'x', NOW).state).toBe('off');
  });

  it('stores a day the source did not give whole, an empty one, and one without trade ids as not complete, and does not pay for them again', async () => {
    const answers: UserFillsPage[] = [
      { rows: [recent(1, 1)], total: 5 },
      { rows: [], total: 0 },
    ];
    const { service, saved } = make({}, () => answers.shift()!);
    await service.step();
    await service.step();
    expect(saved.map((r) => r.complete)).toEqual([false, false]);
    expect(await service.step()).toBe('over');
    const { service: s2, saved: d2 } = make({}, (start) => ({ rows: [old(new Date(start + 5).toISOString())], total: 1 }));
    await s2.step();
    expect(d2[0]).toMatchObject({ complete: false, fills: 0, unverified: { fills: 1 } });
  });

  it('never passes the credit cap, counts what failed reads cost, and stops after failures in a row', async () => {
    const { service, page } = make({ maxCredits: () => 104 });
    expect(await service.step()).toBe('2026-12-03');
    // 3 credits are spent: a full page (102) would pass 104.
    expect(await service.step()).toBe('over');
    expect(page).toHaveBeenCalledTimes(1);
    const broken = make({}, () => {
      throw new Error('down');
    });
    for (let i = 0; i < FUND_HISTORY_MAX_FAILURES; i++) expect(await broken.service.step()).toBeNull();
    expect(await broken.service.step()).toBe('over');
    expect(broken.page).toHaveBeenCalledTimes(FUND_HISTORY_MAX_FAILURES);
    expect(fundHistoryCredits(1_000)).toBe(102);
    expect(dayOf(T)).toBe(D);
  });
});
