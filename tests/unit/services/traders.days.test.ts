/**
 * The daily series of the Traders section: which sample stands for a day, when a day is counted and when it is left out,
 * and that a closed day is counted once for everybody. The active samples are the 2,196 read from the API on 2026-12-07
 * (tests/fixtures/traders/activity.json); the liquidation counts are made up, to test the rules only.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { TRADERS_DAYS_SAMPLES_MEMO_MS, TRADERS_DAYS_SAMPLES_RETRY_MS, TRADERS_LIQUIDATED_DAYS_KEPT, TRADERS_LIQUIDATED_DAYS_KEY } from '../../../src/constants/traders';
import { tradersDaysSchema } from '../../../src/contracts/traders/days';
import { TRADERS_REASON } from '../../../src/contracts/traders/status';
import { buildTradersDays, dayStart, daysToCount, dayValues, firstRange, withCounted, type CountedDay, type DaySample, type LiquidatedDays } from '../../../src/services/traders/traders.days';
import { TradersDaysService, type TradersDaysDeps } from '../../../src/services/traders/traders.days.service';

jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: async () => null, set: async () => undefined } }));

const f = JSON.parse(readFileSync(path.join(__dirname, '../../fixtures/traders/activity.json'), 'utf8')) as { series: { points: { time: number; value: number }[]; readAt: number } };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const recorded: DaySample[] = f.series.points.map((point) => ({ metric: 'active_users_24h', ...point }));
const NOW = f.series.readAt;

const counted = (day: number, over: Partial<CountedDay> = {}): CountedDay => ({ day, wallets: 10, hours: 24, events: 30, usd: 1_000, ...over });

describe('the value of a day', () => {
  it('is the sample of its last hour, for the 92 days of the recording, and never a day still running', () => {
    const days = dayValues(recorded, 'active_users_24h', NOW);
    expect(days).toHaveLength(92);
    for (const { day, value } of days) expect(recorded.find((sample) => sample.time === day + 23 * HOUR)?.value).toBe(value);
    const last = days[days.length - 1];
    // Read while the last hour of that day was still being written: the day is not there.
    expect(dayValues(recorded, 'active_users_24h', last.day + 23.5 * HOUR)).toHaveLength(91);
  });

  it('never fills a missing day, and never mixes the two metrics', () => {
    const d = dayStart(NOW) - 5 * DAY;
    const rows: DaySample[] = [
      { metric: 'active_users_24h', time: d + 23 * HOUR, value: 100 },
      { metric: 'total_fees_24h', time: d + DAY + 23 * HOUR, value: 5_000 },
      { metric: 'active_users_24h', time: d + DAY + 22 * HOUR, value: 999 },
    ];
    const answer = buildTradersDays({ samples: { rows, readAt: NOW }, liquidated: null, btc: null, now: NOW });
    expect(answer.active.data?.rows).toEqual([{ day: d, count: 100 }]);
    expect(answer.fees.data?.rows).toEqual([{ day: d + DAY, usd: 5_000 }]);
    expect(answer.active.status).toBe('stale');
    expect(answer.active.reasons).toEqual([TRADERS_REASON.DAYS_STALE]);
  });
});

describe('the days of the liquidation table', () => {
  const now = dayStart(NOW) + 6 * HOUR;
  const yesterday = dayStart(now) - DAY;

  it('asks for every closed day once, newest first, and yesterday only an hour after its end', () => {
    expect(daysToCount({}, now)).toHaveLength(TRADERS_LIQUIDATED_DAYS_KEPT);
    expect(daysToCount({}, now)[0]).toBe(yesterday);
    expect(daysToCount({}, dayStart(now) + 30 * 60_000)[0]).toBe(yesterday - DAY);
    const all = withCounted({}, daysToCount({}, now), daysToCount({}, now).map((day) => counted(day)), now);
    expect(daysToCount(all, now)).toEqual([]);
    expect(daysToCount(all, now + DAY)).toEqual([yesterday + DAY]);
  });

  it('counts a day with holes again for a few days, then leaves it out for good', () => {
    const others = withCounted({}, daysToCount({}, now), daysToCount({}, now).map((day) => counted(day)), now);
    const kept: LiquidatedDays = { ...others, [yesterday]: { counted: counted(yesterday, { hours: 15 }), at: now } };
    expect(daysToCount(kept, now + HOUR)).toEqual([]);
    expect(daysToCount(kept, now + 7 * HOUR)).toEqual([yesterday]);
    const late = { ...kept, [yesterday]: { counted: counted(yesterday, { hours: 15 }), at: yesterday + 6 * DAY } };
    expect(daysToCount(late, yesterday + 8 * DAY)).not.toContain(yesterday);
  });

  it('reads one unbroken range at a time', () => {
    expect(firstRange([], 10)).toBeNull();
    expect(firstRange([yesterday, yesterday - DAY, yesterday - 3 * DAY], 10)).toEqual({ from: yesterday - DAY, to: yesterday + DAY, days: [yesterday, yesterday - DAY] });
    expect(firstRange(daysToCount({}, now), 10)?.days).toHaveLength(10);
  });

  it('gives the whole days, names the ones left out, and says nothing of the time before the table', () => {
    const kept: LiquidatedDays = {
      [yesterday - 3 * DAY]: { counted: null, at: now },
      [yesterday - 2 * DAY]: { counted: counted(yesterday - 2 * DAY), at: now },
      [yesterday - DAY]: { counted: counted(yesterday - DAY, { hours: 21 }), at: now },
      [yesterday]: { counted: counted(yesterday, { hours: 22, wallets: 7 }), at: now },
    };
    const answer = buildTradersDays({ samples: null, liquidated: kept, btc: null, now });
    expect(tradersDaysSchema.safeParse(answer).success).toBe(true);
    expect(answer.liquidated.status).toBe('ok');
    expect(answer.liquidated.data?.rows.map((row) => [row.day, row.wallets])).toEqual([[yesterday - 2 * DAY, 10], [yesterday, 7]]);
    expect(answer.liquidated.data?.leftOut).toEqual([yesterday - DAY]);
    // Not read is not empty: each has its own reason.
    expect([answer.active, answer.fees].map((block) => [block.status, block.reasons])).toEqual([
      ['unavailable', [TRADERS_REASON.SAMPLES_NOT_READ]],
      ['unavailable', [TRADERS_REASON.SAMPLES_NOT_READ]],
    ]);
    const none = buildTradersDays({ samples: { rows: [], readAt: now }, liquidated: kept, btc: null, now });
    expect(none.active.reasons).toEqual([TRADERS_REASON.SERIES_EMPTY]);
    expect(none.fees.reasons).toEqual([TRADERS_REASON.FEES_EMPTY]);
    expect(answer.btc.reasons).toEqual([TRADERS_REASON.BTC_NO_COPY]);
  });
});

describe('the closes of Bitcoin', () => {
  it('leave out the day the candle was read in, and start one day before the first active day', () => {
    const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
    const first = dayStart(NOW) - 3 * DAY;
    const rows: [string, number][] = [-2, -1, 0, 1, 2, 3].map((n) => [iso(first + n * DAY), 100 + n]);
    const samples = { rows: [{ metric: 'active_users_24h', time: first + 23 * HOUR, value: 10 }], readAt: NOW };
    const answer = buildTradersDays({ samples, liquidated: null, btc: { rows, readAt: first + 3 * DAY + HOUR }, now: NOW });
    expect(answer.btc.data?.rows.map((row) => row.close)).toEqual([99, 100, 101, 102]);
  });
});

describe('the service', () => {
  const now = dayStart(NOW) + 6 * HOUR;
  const make = (over: Partial<TradersDaysDeps> = {}, clock = { now }) => {
    const store = new Map<string, string>();
    const countDays = jest.fn(async (from: Date, to: Date): Promise<CountedDay[]> => {
      const rows: CountedDay[] = [];
      for (let day = from.getTime(); day < to.getTime(); day += DAY) rows.push(counted(day));
      return rows;
    });
    const samples = jest.fn(async () => recorded);
    const deps: TradersDaysDeps = {
      samples,
      countDays,
      load: async (key) => store.get(key) ?? null,
      save: async (key, value) => void store.set(key, value),
      lock: async (_key, _ttl, run) => {
        await run();
        return true;
      },
      enabled: () => true,
      now: () => clock.now,
      ...over,
    };
    return { service: new TradersDaysService(deps), deps, store, countDays, samples, clock };
  };

  it('counts the closed days once whatever the number of requests, then one day a day', async () => {
    const { service, countDays, samples, clock, store } = make();
    await Promise.all(Array.from({ length: 20 }, () => service.get()));
    await service.get();
    expect(countDays).toHaveBeenCalledTimes(TRADERS_LIQUIDATED_DAYS_KEPT / 10);
    expect(samples).toHaveBeenCalledTimes(1);
    clock.now += DAY;
    await service.get();
    await new Promise((resolve) => setImmediate(resolve));
    expect(countDays).toHaveBeenCalledTimes(TRADERS_LIQUIDATED_DAYS_KEPT / 10 + 1);
    // A process that starts now finds the days in the copy and counts none.
    const other = make({ load: async (key) => store.get(key) ?? null }, clock);
    const answer = await other.service.get();
    expect(other.countDays).not.toHaveBeenCalled();
    expect(answer?.json).toContain('"liquidated":{"status":"ok"');
    expect(store.has(TRADERS_LIQUIDATED_DAYS_KEY)).toBe(true);
  });

  it('says that the samples could not be read, waits a minute before the next try, then serves the last read', async () => {
    let down = true;
    const samples = jest.fn(async () => (down ? Promise.reject(new Error('down')) : recorded));
    const { service, clock } = make({ samples });
    const active = async () => JSON.parse((await service.get())!.json).data.active;
    expect(await active()).toMatchObject({ status: 'unavailable', data: null, reasons: [TRADERS_REASON.SAMPLES_NOT_READ] });
    for (let request = 0; request < 5; request += 1) await service.get();
    expect(samples).toHaveBeenCalledTimes(1);
    down = false;
    clock.now += TRADERS_DAYS_SAMPLES_RETRY_MS;
    expect((await active()).data.rows).toHaveLength(92);
    expect(samples).toHaveBeenCalledTimes(2);
    down = true;
    clock.now += TRADERS_DAYS_SAMPLES_MEMO_MS;
    const readAt = (await active()).readAt;
    expect((await active()).data.rows).toHaveLength(92);
    expect(readAt).toBe(clock.now - TRADERS_DAYS_SAMPLES_MEMO_MS);
    expect(samples).toHaveBeenCalledTimes(3);
  });

  it('answers without the liquidated wallets when they cannot be counted, and is null when nothing is there or it is off', async () => {
    const failing = make({ countDays: async () => Promise.reject(new Error('down')) });
    const answer = JSON.parse((await failing.service.get())!.json).data;
    expect(answer.active.data.rows).toHaveLength(92);
    expect(answer.liquidated).toMatchObject({ status: 'unavailable', data: null, reasons: [TRADERS_REASON.LIQUIDATED_DAYS_EMPTY] });
    expect(await make({ samples: async () => [], countDays: async () => [] }).service.get()).toBeNull();
    expect(await make({ enabled: () => false }).service.get()).toBeNull();
  });
});
