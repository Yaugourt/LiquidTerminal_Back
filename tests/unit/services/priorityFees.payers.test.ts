/** Who paid the priority fees of each day: when the ranking of a closed day is taken, what it costs, and the figures. No key, no network. */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: jest.fn(), set: jest.fn(), subscribe: jest.fn(async () => undefined), getClient: jest.fn() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));

import { priorityFeesCopyKey } from '../../../src/constants/priorityFees';
import type { PfPayer } from '../../../src/contracts/priorityFees/overview';
import { PAYERS_REASON, priorityFeesPayersSchema } from '../../../src/contracts/priorityFees/payers';
import { buildPriorityFeesPayers, payersDays, type StoredPayers } from '../../../src/services/priorityFees/priorityFees.payers';
import { PriorityFeesPayersService, type PriorityFeesPayersDeps } from '../../../src/services/priorityFees/priorityFees.payers.service';
import { priorityFeesPayersDailyEnabled } from '../../../src/services/priorityFees/priorityFees.switches';

const DAY = 86_400_000;
const MINUTE = 60_000;
const MIDNIGHT = Date.UTC(2026, 11, 29);
const A = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
const payers = (...hype: number[]): PfPayer[] => hype.map((paid, i) => ({ address: A(i + 1), hype: paid, fills: 10 }));
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function world(now: number, over: Partial<PriorityFeesPayersDeps> = {}) {
  const kept = new Map<string, string>();
  const days = new Map<string, StoredPayers>();
  const clock = { now };
  const rank = jest.fn(async () => payers(50, 30, 20));
  const deps: PriorityFeesPayersDeps = {
    storage: { load: async (key) => kept.get(key) ?? null, save: async (key, value) => void kept.set(key, value) },
    rank,
    days: {
      save: async (one) => {
        if (days.has(one.day)) return false;
        days.set(one.day, one);
        return true;
      },
      has: async (day) => days.has(day),
      read: async (from) => [...days.values()].filter(({ day }) => day >= from).sort((a, b) => (a.day < b.day ? -1 : 1)),
    },
    lock: async (_key, _ttl, run) => {
      await run();
      return true;
    },
    enabled: () => true,
    paid: () => true,
    now: () => clock.now,
    ...over,
  };
  const overview = (readAt: number, rows: PfPayer[] = payers(9, 1)) => kept.set(priorityFeesCopyKey('payers24h'), JSON.stringify({ readAt, data: rows }));
  return { service: new PriorityFeesPayersService(deps), kept, days, clock, rank, overview };
}

describe('the ranking of a closed day', () => {
  it('is paid once a day, ten minutes after midnight, for the day before', async () => {
    const { service, days, clock, rank } = world(MIDNIGHT);
    for (let minute = 0; minute < 24 * 60; minute += 2) {
      clock.now = MIDNIGHT + minute * MINUTE;
      await service.step();
      if (minute === 8) expect(rank).not.toHaveBeenCalled();
    }
    expect(rank).toHaveBeenCalledTimes(1);
    expect([...days.keys()]).toEqual(['2026-12-28']);
    expect(days.get('2026-12-28')!.readAt).toBe(MIDNIGHT + 10 * MINUTE);
  });

  it('costs nothing when the Overview read it after midnight', async () => {
    const { service, days, clock, rank, overview } = world(MIDNIGHT);
    overview(MIDNIGHT + 3 * MINUTE);
    for (const minute of [4, 12, 20]) {
      clock.now = MIDNIGHT + minute * MINUTE;
      await service.step();
    }
    expect(rank).not.toHaveBeenCalled();
    expect(days.get('2026-12-28')).toMatchObject({ readAt: MIDNIGHT + 3 * MINUTE, rows: payers(9, 1) });
  });

  it('is never the one of a copy read before midnight', async () => {
    const { service, days, clock, overview } = world(MIDNIGHT, { paid: () => false });
    overview(MIDNIGHT - MINUTE);
    clock.now = MIDNIGHT + 5 * MINUTE;
    await service.step();
    expect(days.size).toBe(0);
  });

  it('spends nothing with the switch off, and still keeps the free one', async () => {
    const { service, days, clock, rank, overview } = world(MIDNIGHT, { paid: () => false });
    for (let minute = 0; minute < 60; minute += 2) {
      clock.now = MIDNIGHT + minute * MINUTE;
      await service.step();
    }
    expect([rank.mock.calls.length, days.size]).toEqual([0, 0]);
    clock.now += DAY - 50 * MINUTE;
    overview(clock.now - MINUTE);
    await service.step();
    expect(rank).not.toHaveBeenCalled();
    expect([...days.keys()]).toEqual(['2026-12-29']);
  });

  it('is tried three times at most, then the day is lost', async () => {
    const { service, days, clock, rank } = world(MIDNIGHT);
    rank.mockRejectedValue(new Error('down') as never);
    for (let minute = 0; minute < 120; minute += 2) {
      clock.now = MIDNIGHT + minute * MINUTE;
      await service.step();
    }
    expect(rank).toHaveBeenCalledTimes(3);
    expect(days.size).toBe(0);
  });

  it('is not paid when the try cannot be written down', async () => {
    const { service, rank } = world(MIDNIGHT + 15 * MINUTE, {
      storage: {
        load: async () => null,
        save: async () => {
          throw new Error('Redis is away');
        },
      },
    });
    await service.step();
    expect(rank).not.toHaveBeenCalled();
  });

  it('is off unless the word true', () => {
    const before = process.env.PRIORITY_FEES_PAYERS_DAILY_ENABLED;
    for (const [value, on] of [[undefined, false], ['', false], ['1', false], ['yes', false], ['true', true]] as const) {
      if (value === undefined) delete process.env.PRIORITY_FEES_PAYERS_DAILY_ENABLED;
      else process.env.PRIORITY_FEES_PAYERS_DAILY_ENABLED = value;
      expect(priorityFeesPayersDailyEnabled()).toBe(on);
    }
    if (before === undefined) delete process.env.PRIORITY_FEES_PAYERS_DAILY_ENABLED;
    else process.env.PRIORITY_FEES_PAYERS_DAILY_ENABLED = before;
  });
});

describe('the figures', () => {
  const FIRST = Date.UTC(2026, 11, 1);
  /** Day `i` is paid by the same twenty addresses and by `i % 3` that no other day has. */
  const stored = (count: number, without: number[] = []): StoredPayers[] =>
    Array.from({ length: count }, (_, i) => i)
      .filter((i) => !without.includes(i))
      .map((i) => ({
        day: dayOf(FIRST + i * DAY),
        readAt: FIRST + (i + 1) * DAY + 10 * MINUTE,
        rows: [...payers(...Array.from({ length: 20 }, (__, rank) => 40 - rank)), ...Array.from({ length: i % 3 }, (__, extra) => ({ address: A(1_000 + i * 10 + extra), hype: 1, fills: 1 }))],
      }));
  const totals = (count: number) => Array.from({ length: count }, (_, i) => ({ day: dayOf(FIRST + i * DAY), hype: 1_000, fills: 1, allFills: 2, payers: 300 }));

  it('are shares of the whole day, not of the ranking', () => {
    const [day] = payersDays(stored(1), totals(1));
    expect(day).toMatchObject({ hype: 1_000, payers: 300, ranked: 20, first: 0.04, topTen: 0.355 });
  });

  it('give no new address before seven days are stored, then those of no earlier list', () => {
    const days = payersDays(stored(12), totals(12));
    expect(days.map((one) => one.fresh)).toEqual([null, null, null, null, null, null, null, 1, 2, 0, 1, 2]);
    expect(days[7].comparedDays).toBe(7);
  });

  it('leave a day that was not kept empty, and never bridge it', () => {
    const days = payersDays(stored(12, [9]), totals(12));
    expect(days).toHaveLength(12);
    expect(days[9]).toEqual({ day: '2026-12-10', readAt: null, hype: null, payers: null, ranked: null, first: null, topTen: null, fresh: null, comparedDays: 9 });
    expect(days[10].comparedDays).toBe(9);
  });

  it('give no share without the total of the day, nor when the ranking holds more than it', () => {
    const [without] = payersDays(stored(1), []);
    const [over] = payersDays(stored(1), [{ day: '2026-12-01', hype: 100 }]);
    expect([without.first, without.topTen, over.first, over.topTen]).toEqual([null, null, 0.4, null]);
  });

  it('show 90 days and compare with the 30 before', () => {
    const days = payersDays(stored(119), totals(119));
    expect([days.length, days[0].comparedDays, days[89].day]).toEqual([90, 29, stored(119)[118].day]);
  });

  it('follow the contract in every state', () => {
    const now = FIRST + 12 * DAY + 30 * MINUTE;
    const read = { readAt: now, data: totals(12) };
    const build = (over: Partial<Parameters<typeof buildPriorityFeesPayers>[0]>) => priorityFeesPayersSchema.strict().parse(buildPriorityFeesPayers({ stored: stored(12), totals: read, collecting: true, now, ...over }));
    expect(build({}).block).toMatchObject({ status: 'ok', reasons: [], readAt: FIRST + 12 * DAY + 10 * MINUTE, data: { limit: 100, daysMissing: 0, summary: { days: 12, topTen: 0.355, fresh: 1, freshDays: 5 } } });
    expect(build({ stored: [], collecting: false }).block).toMatchObject({ status: 'unavailable', reasons: [PAYERS_REASON.OFF], data: null });
    expect(build({ stored: [] }).block.reasons).toEqual([PAYERS_REASON.WAITING]);
    expect(build({ stored: null }).block.reasons).toEqual([PAYERS_REASON.NO_DATA]);
    expect(build({ collecting: false }).block).toMatchObject({ status: 'ok', reasons: [PAYERS_REASON.OFF] });
    expect(build({ totals: null }).block).toMatchObject({ status: 'partial', reasons: [PAYERS_REASON.TOTALS_NO_DATA], data: { summary: { days: 0, topTen: null } } });
    expect(build({ now: now + 3 * DAY }).block).toMatchObject({ status: 'stale', reasons: [PAYERS_REASON.STALE] });
  });

  it('take no total read before the end of its day: it holds a part of the day', () => {
    // The ranking of 1 December holds 60 HYPE for its ten first; the day ends at 100, and counted 75 at 18:00.
    const [one] = stored(1);
    const kept = { ...one, rows: payers(...Array.from({ length: 10 }, () => 6)) };
    const now = FIRST + DAY + 30 * MINUTE;
    const dayWith = (readAt: number, hype: number) => buildPriorityFeesPayers({ stored: [kept], totals: { readAt, data: [{ day: kept.day, hype }] as Parameters<typeof payersDays>[1][number][] }, collecting: true, now }).block.data!;
    const early = dayWith(FIRST + 18 * 60 * MINUTE, 75);
    expect(early.days[0]).toMatchObject({ day: '2026-12-01', readAt: kept.readAt, ranked: 10, hype: null, first: null, topTen: null });
    expect(early.daysMissing).toBe(0);
    expect(dayWith(FIRST + DAY - 1, 99).days[0].topTen).toBeNull();
    expect(dayWith(FIRST + DAY, 100).days[0]).toMatchObject({ hype: 100, first: 0.06, topTen: 0.6 });
  });
});
