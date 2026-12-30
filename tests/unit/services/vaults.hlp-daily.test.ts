import { HLP_DETAILS_KEY } from '../../../src/constants/vaults';
import { HLP_DAILY_KEY, hlpDailyCredits } from '../../../src/constants/vaults.hlp-daily';
import { HLP_DAILY_REASON, vaultsHlpDailySchema, type VaultsHlpDaily } from '../../../src/contracts/vaults/hlp-daily';
import { buildResults, mergedDays, readFollowers, resultsOf, rowsToAsk, withLiquidations, type StoredDay } from '../../../src/services/vaults/vaults.hlp-daily';
import { HlpDailyService, type HlpDailyDeps } from '../../../src/services/vaults/vaults.hlp-daily.service';
import type { SeriesPoint } from '../../../src/services/vaults/vaults.reading';
import { takeTry } from '../../../src/utils/paid-read-guard';
import { hlpFollowersEnabled } from '../../../src/utils/vaults-switches';
import { NOW, recordedWorld } from '../../fixtures/vaults/answers';
import hlpAnswer from '../../fixtures/vaults/hlp-daily-check.json';

jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OLDEST = Date.UTC(2026, 6, 1);
const at = (day: number, hour = 23, minute = 45) => Date.UTC(2026, 11, day, hour, minute);
/** The daily snapshots as the provider documents them, newest first; the count of day `d` is 90,000 + d. */
const snapshots = (now: number, rows: number) =>
  Array.from({ length: rows }, (_, i) => {
    const time = i === 0 ? now - HOUR : Math.floor(now / DAY) * DAY - (i - 1) * DAY - 12 * 60_000;
    return { time, day: new Date(time).toISOString().slice(0, 10), totalDeposits: 49e6, accountValue: 48e6, totalNotional: 0, totalRawPnl: -1e6, nPositions: 0, followerCount: 90_000 + rows - i };
  });

interface World {
  service: HlpDailyService;
  store: Map<string, string>;
  asked: number[];
  clock: { now: number };
  deps: HlpDailyDeps;
  read: () => Promise<VaultsHlpDaily>;
}
function world(over: Partial<HlpDailyDeps> = {}): World {
  // The recorded copy of HLP of 21 Dec 2026, as if read a day later: its last day is closed.
  const clock = { now: Math.floor(NOW / DAY) * DAY + DAY + 2 * HOUR };
  const copy = JSON.parse(recordedWorld().store.get(HLP_DETAILS_KEY)!) as { data: unknown };
  const store = new Map([[HLP_DETAILS_KEY, JSON.stringify({ readAt: clock.now - 60_000, data: copy.data })]]);
  const asked: number[] = [];
  const deps: HlpDailyDeps = {
    storage: { load: async (key) => store.get(key) ?? null, save: async (key, value) => void store.set(key, value) },
    snapshots: async (limit) => {
      asked.push(limit);
      return snapshots(clock.now, limit);
    },
    liquidations: async (since) => ({ hours: new Map(Array.from({ length: Math.ceil((clock.now - since.getTime()) / HOUR) }, (_, i) => [since.getTime() + i * HOUR, 1_000_000])), oldest: OLDEST }),
    lock: async (_key, _ttl, run) => {
      await run();
      return true;
    },
    enabled: () => true,
    counting: () => true,
    now: () => clock.now,
    ...over,
  };
  const service = new HlpDailyService(deps);
  const read = async () => {
    clock.now += 11_000;
    return vaultsHlpDailySchema.parse(JSON.parse((await service.answer()).json).data);
  };
  return { service, store, asked, clock, deps, read };
}

describe('the switch of the follower counts', () => {
  afterEach(() => delete process.env.VAULTS_HLP_DAILY_ENABLED);

  it('is off unless the word true', () => {
    for (const value of [undefined, '', 'false', '1', 'yes']) {
      if (value === undefined) delete process.env.VAULTS_HLP_DAILY_ENABLED;
      else process.env.VAULTS_HLP_DAILY_ENABLED = value;
      expect(hlpFollowersEnabled()).toBe(false);
    }
    process.env.VAULTS_HLP_DAILY_ENABLED = 'true';
    expect(hlpFollowersEnabled()).toBe(true);
  });

  it('off: the results are kept all the same, the data source is never asked, and the counts say they are not collected', async () => {
    const w = world({ counting: () => false });
    for (let day = 0; day < 3; day++) {
      await w.service.step();
      w.clock.now += DAY;
    }
    w.clock.now -= 3 * DAY;
    const { results, followers } = await w.read();
    expect(results.status).toBe('ok');
    expect(results.data!.days).toHaveLength(30);
    expect(results.data!.compare).not.toBeNull();
    expect(followers).toMatchObject({ status: 'unavailable', reasons: [HLP_DAILY_REASON.OFF], data: null });
    expect(w.asked).toEqual([]);
  });

  it('switched on later, the counts start the same day; switched off again, they are no longer given', async () => {
    let counting = false;
    const w = world({ counting: () => counting });
    await w.service.step();
    counting = true;
    w.clock.now += 10 * 60_000;
    await w.service.step();
    expect(w.asked).toEqual([90]);
    expect((await w.read()).followers.status).toBe('ok');
    counting = false;
    expect((await w.read()).followers).toMatchObject({ status: 'unavailable', reasons: [HLP_DAILY_REASON.OFF], data: null });
  });

  it('the section off: no timer, no read of anything', async () => {
    const storage = { load: jest.fn(), save: jest.fn() };
    const w = world({ enabled: () => false, storage });
    const timers = jest.spyOn(global, 'setInterval');
    w.service.startPolling();
    await w.service.step();
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();
    expect(storage.load).not.toHaveBeenCalled();
  });
});

describe('the spend', () => {
  it('is 90 rows once, then ten rows a day, however often the job looks', async () => {
    const w = world();
    for (let day = 0; day < 4; day++) {
      for (let look = 0; look < 20; look++) {
        await w.service.step();
        w.clock.now += 10 * 60_000;
      }
      w.clock.now += DAY - 200 * 60_000;
    }
    expect(w.asked).toEqual([90, 10, 10, 10]);
    expect(w.asked.map(hlpDailyCredits)).toEqual([11, 3, 3, 3]);
  });

  it('is nothing in the first hour of a day, and one longer read after a stop', async () => {
    const w = world();
    w.clock.now = Math.floor(w.clock.now / DAY) * DAY + 30 * 60_000;
    await w.service.step();
    expect(w.asked).toEqual([]);
    expect(rowsToAsk({ '2026-12-01': { at: at(1), count: 1 } }, at(20))).toBe(20);
    expect(rowsToAsk({ '2026-01-01': { at: 0, count: 1 } }, at(20))).toBe(90);
  });

  it('ends for good at a first answer with no row, or with no count, and says which', async () => {
    for (const [answer, reason] of [[[], HLP_DAILY_REASON.NOT_COVERED], [[{ time: at(3), followerCount: null }], HLP_DAILY_REASON.UNREADABLE], [{ error: 'x' }, HLP_DAILY_REASON.UNREADABLE]] as const) {
      const call = jest.fn(async () => answer);
      const w = world({ snapshots: call });
      for (let day = 0; day < 5; day++) {
        await w.service.step();
        w.clock.now += DAY;
      }
      expect(call).toHaveBeenCalledTimes(1);
      const { followers, results } = await w.read();
      expect(followers).toMatchObject({ status: 'unavailable', reasons: [reason] });
      // The free half goes on.
      expect(results.data!.days.length).toBeGreaterThan(20);
    }
  });

  it('is at most three tries a day when the call fails, half an hour apart', async () => {
    const call = jest.fn(async () => Promise.reject(new Error('down')));
    const w = world({ snapshots: call });
    for (let look = 0; look < 100; look++) {
      await w.service.step();
      w.clock.now += 10 * 60_000;
    }
    expect(call).toHaveBeenCalledTimes(3);
    expect((await w.read()).followers).toMatchObject({ status: 'unavailable', reasons: [HLP_DAILY_REASON.WAITING] });
  });

  it('is nothing when the try cannot be written down, or the record cannot be read', async () => {
    const down = async () => Promise.reject(new Error('redis down'));
    const w = world();
    await new HlpDailyService({ ...w.deps, storage: { ...w.deps.storage, save: down } }).step();
    await new HlpDailyService({ ...w.deps, storage: { ...w.deps.storage, load: down } }).step();
    expect(w.asked).toEqual([]);
  });

  it('a try left open by a process that died counts, and waits', () => {
    const limits = { perDay: 3, retryMs: 1_000 };
    const open = takeTry({ day: '', calls: 0, failedAt: null }, at(1), limits)!;
    expect(open).toEqual({ day: '2026-12-01', calls: 1, failedAt: at(1) });
    expect(takeTry(open, at(1) + 999, limits)).toBeNull();
    expect(takeTry({ ...open, calls: 3 }, at(1) + 1_000, limits)).toBeNull();
    expect(takeTry({ ...open, calls: 3 }, at(2), limits)).toMatchObject({ day: '2026-12-02', calls: 1 });
  });
});

describe('the days', () => {
  it("a result is the vault's own: HLP's change of value less its net deposits, day by day (Hyperliquid's public API, 29 Dec 2026)", () => {
    const month = hlpAnswer.month as SeriesPoint[];
    const found = resultsOf(month, month[month.length - 1][0]);
    expect(Object.keys(found)).toHaveLength(30);
    const valueAt = new Map(month.map(([time, value]) => [time, value]));
    for (const { day, netDepositsUsd } of hlpAnswer.days) {
      const { from, to, resultUsd } = found[day];
      expect(Math.abs(valueAt.get(to)! - valueAt.get(from)! - netDepositsUsd - resultUsd)).toBeLessThan(2);
    }
    // Its own perp account and its seven inner vaults, over the same month: nothing of either is left out.
    const gain = month[month.length - 1][2];
    expect(Math.abs(hlpAnswer.perpMonthUsd + hlpAnswer.innerMonthUsd.reduce((sum, usd) => sum + usd, 0) - gain)).toBeLessThan(1_000);
  });

  it('a result is the gain between the last readings of two days, never of the running day nor over a gap', () => {
    const month: SeriesPoint[] = [[at(1), 100, 10], [at(2, 9), 100, 12], [at(2), 100, 15], [at(3, 12), 100, 11], [at(5), 100, 40], [at(6), 90, 35], [at(7, 5), 90, 99]];
    const found = resultsOf(month, at(7, 6));
    expect(Object.fromEntries(Object.entries(found).map(([day, row]) => [day, row.resultUsd]))).toEqual({ '2026-12-02': 5, '2026-12-06': -5 });
    // 3 Dec: 12 h 15 after the reading before it; 5 Dec: none the day before.
    expect(found['2026-12-06']).toEqual({ from: at(5), to: at(6), resultUsd: -5, valueUsd: 90 });
  });

  it('keeps a day as first read, and forgets the oldest', () => {
    const row = (resultUsd: number): StoredDay => ({ from: 0, to: 1, resultUsd, valueUsd: 1 });
    const merged = mergedDays({ '2026-12-01': row(1), '2024-01-01': row(9) }, { '2026-12-01': row(2), '2026-12-02': row(3) }, at(3));
    expect(Object.entries(merged).map(([day, { resultUsd }]) => [day, resultUsd])).toEqual([['2026-12-01', 1], ['2026-12-02', 3]]);
  });

  it('a liquidated value covers the same hours; three empty hours leave the day without one, never at 0', () => {
    const hours = new Map(Array.from({ length: 72 }, (_, i) => [at(1, 0, 0) + i * HOUR, i]));
    const days = { a: { from: at(1), to: at(2), resultUsd: 1, valueUsd: 1 } };
    // From the hour of 23:45 on day 1 (index 23) to the hour before 23:45 on day 2 (index 46).
    const sum = Array.from({ length: 24 }, (_, i) => 23 + i).reduce((a, b) => a + b, 0);
    expect(withLiquidations(days, hours).a.liquidatedUsd).toBe(sum);
    for (const i of [30, 31]) hours.delete(at(1, 0, 0) + i * HOUR);
    expect(withLiquidations(days, hours).a.liquidatedUsd).toBe(sum - 61);
    hours.delete(at(1, 0, 0) + 32 * HOUR);
    expect(withLiquidations(days, hours).a.liquidatedUsd).toBeNull();
  });

  it('compares the quarter of the days with most liquidations with the others, from 20 days on', () => {
    const rows = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [new Date(at(1) - (n - i) * DAY).toISOString().slice(0, 10), { from: 0, to: 1, resultUsd: i % 2 ? i : -i, valueUsd: 1, liquidatedUsd: i * 10 }]));
    expect(buildResults({ days: rows(19) }).compare).toBeNull();
    // The five heaviest: 15, -16, 17, -18, 19.
    expect(buildResults({ days: rows(20) }).compare).toEqual({ heavy: { days: 5, up: 3, medianUsd: 15, fromUsd: 150 }, others: { days: 15, up: 7, medianUsd: 0 } });
    const holed = { ...rows(20), '2026-11-20': { from: 0, to: 1, resultUsd: 5, valueUsd: 1, liquidatedUsd: null } };
    delete (holed as Record<string, unknown>)['2026-11-25'];
    expect(buildResults({ days: holed })).toMatchObject({ daysWithoutLiquidations: 1, daysMissing: 1, compare: null });
  });

  it('reads the counts of closed days only, the last of each', () => {
    const answer = [{ time: at(3, 5), followerCount: 9 }, { time: at(2), followerCount: 8 }, { time: at(2, 4), followerCount: 7 }, { time: at(1), followerCount: '6' }, null];
    expect(readFollowers(answer, at(3, 6))).toEqual({ '2026-12-02': { at: at(2), count: 8 } });
  });
});

describe('the answer', () => {
  it('gives the results of the recorded copy with their liquidations, and both lines', async () => {
    const w = world();
    await w.service.step();
    const { results, followers } = await w.read();
    expect(results.status).toBe('ok');
    // 30 days between 31 last readings of a day; every one within 16 to 32 hours of the one before.
    expect(results.data!.days).toHaveLength(30);
    expect(results.data!.days.find((row) => row.day === '2026-12-04')!.resultUsd).toBeCloseTo(-1_044_334, 0);
    expect(results.data!.days.every((row) => row.liquidatedUsd! >= 17e6 && row.liquidatedUsd! <= 28e6)).toBe(true);
    expect(followers.data!.followers).toHaveLength(89);
    expect(followers.data!.change!.valueUsd[1]).toBeCloseTo(135_021_594.78, 1);
    // The provider's own value of HLP is used nowhere.
    expect(JSON.stringify({ results, followers })).not.toContain('48000000');
  });

  it('says how far back the stored liquidations go, that none is stored, or nothing while the table was not read', async () => {
    const w = world();
    await w.service.step();
    expect((await w.read()).results.data!.liquidationsSince).toEqual({ at: OLDEST });
    const empty = world({ liquidations: async () => ({ hours: new Map(), oldest: null }) });
    await empty.service.step();
    const { data } = (await empty.read()).results;
    expect(data).toMatchObject({ liquidationsSince: { at: null }, daysWithoutLiquidations: 30, compare: null });
    expect(data!.days.every((row) => row.liquidatedUsd === null)).toBe(true);
    // Filled later, the same days get their value.
    await new HlpDailyService({ ...empty.deps, liquidations: w.deps.liquidations }).step();
    expect((await empty.read()).results.data!.daysWithoutLiquidations).toBe(0);
    const down = world({ liquidations: async () => Promise.reject(new Error('db down')) });
    await down.service.step();
    expect((await down.read()).results.data!.liquidationsSince).toBeNull();
    // The paid half does not wait for the table.
    expect(down.asked).toEqual([90]);
  });

  it('a copy of HLP read before midnight makes no record: the end of the day may be missing', async () => {
    const w = world();
    const copy = JSON.parse(w.store.get(HLP_DETAILS_KEY)!) as { readAt: number; data: unknown };
    w.store.set(HLP_DETAILS_KEY, JSON.stringify({ ...copy, readAt: copy.readAt - 3 * HOUR }));
    await w.service.step();
    expect((await w.read()).results).toMatchObject({ status: 'unavailable', reasons: [HLP_DAILY_REASON.WAITING] });
    w.store.set(HLP_DETAILS_KEY, JSON.stringify(copy));
    await w.service.step();
    expect((await w.read()).results.status).toBe('ok');
  });

  it('a table that cannot be read leaves the liquidated value out, and the next look fills it for no credit', async () => {
    let up = false;
    const w = world();
    const liquidations = w.deps.liquidations;
    const service = new HlpDailyService({ ...w.deps, liquidations: async (since) => (up ? liquidations(since) : Promise.reject(new Error('db down'))) });
    await service.step();
    expect(JSON.parse((await service.answer()).json).data.results.data.daysWithoutLiquidations).toBe(30);
    up = true;
    w.clock.now += 10 * 60_000;
    await service.step();
    expect(JSON.parse((await service.answer()).json).data.results.data.daysWithoutLiquidations).toBe(0);
    expect(w.asked).toEqual([90]);
  });

  it('the follower counts are old when the last one is, however recent the read that gave it', async () => {
    for (const [late, status] of [[1, 'ok'], [3, 'stale'], [30, 'stale']] as const) {
      const w = world({ snapshots: async (limit) => snapshots(w.clock.now - late * DAY, limit) });
      await w.service.step();
      const { followers } = await w.read();
      expect([late, followers.status]).toEqual([late, status]);
      expect(followers.reasons).toEqual(status === 'stale' ? [HLP_DAILY_REASON.STALE] : []);
      expect(followers.data!.followers.length).toBeGreaterThan(0);
    }
  });

  it('is old two days after the last record, and keeps its read time', async () => {
    const w = world();
    await w.service.step();
    const { madeAt } = JSON.parse(w.store.get(HLP_DAILY_KEY)!) as { madeAt: number };
    w.clock.now += 3 * DAY;
    const { results } = await w.read();
    expect(results).toMatchObject({ status: 'stale', readAt: madeAt, reasons: [HLP_DAILY_REASON.STALE] });
  });
});
