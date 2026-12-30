/**
 * "Is this app growing, or was it one good week?": the history of one builder on the real daily rows of 15 November to
 * 19 December, read on the 21st: the file of the 20th was still to come. A case the recording does not hold is made by
 * taking rows out of it. The service: one read a minute per address, the last one kept when the table fails.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalPages: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/cache.service', () => ({ cacheService: {} }));

import { builderCodesHistorySchema } from '../../../src/contracts/builder-codes/builder';
import { BUILDER_CODES_REASON } from '../../../src/contracts/builder-codes/status';
import type { BuilderOwnDays } from '../../../src/repositories/prisma/builder-daily.repository';
import { BuilderCodesBuilderService, type BuilderCodesBuilderDeps } from '../../../src/services/builder-codes/builder-codes.builder.service';
import { historyBlock } from '../../../src/services/builder-codes/builder-codes.history';
import { HISTORY_AT, HISTORY_END, ownDaysOf, REAL_BUILDERS, REAL_ROWS, type DailyRow } from '../../fixtures/builder-codes/trends';

const CLOSED = '2026-12-20';
const WINDOW = { from: '2026-11-02', to: CLOSED };
const read = (rows: readonly DailyRow[] = REAL_ROWS, id = 1, cursor: string | null = HISTORY_END) => ownDaysOf(rows, id, { ...WINDOW, cursor });
const blockOf = (own: BuilderOwnDays | null, closed = CLOSED, now = HISTORY_AT) => historyBlock(own, closed, now);
const dataOf = (own: BuilderOwnDays) => blockOf(own).data!;
const middle = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;
};

describe('the history of one builder, on real days', () => {
  const block = blockOf(read());
  const data = block.data!;
  const own = REAL_ROWS.filter((row) => row.builderId === 1).sort((a, b) => a.day.localeCompare(b.day));

  it('has a slot a day for five weeks and the day whose file is still to come, which is no zero', () => {
    expect(builderCodesHistorySchema.safeParse(data).success).toBe(true);
    expect(block).toMatchObject({ status: 'ok', readAt: HISTORY_AT, source: ['hyperliquid', 'liquidterminal'], reasons: [] });
    expect(data.days).toHaveLength(36);
    expect([data.days[0], data.days[35], data.lastDay, data.firstDay, data.daysRead]).toEqual(['2026-11-15', CLOSED, HISTORY_END, '2026-11-15', 35]);
    expect([...data.fees]).toEqual([...own.map((row) => row.fees), null]);
    expect([...data.users]).toEqual([...own.map((row) => row.users), null]);
    expect(data.totalFees).toBeCloseTo(own.reduce((sum, row) => sum + row.fees, 0), 4);
  });

  it.each(REAL_BUILDERS.map((builder) => builder.id))('compares the median day of the last week with the four weeks before, for builder %i', (id) => {
    const rows = REAL_ROWS.filter((row) => row.builderId === id).sort((a, b) => a.day.localeCompare(b.day));
    const { feesMedian, usersMedian, best, totalFees } = dataOf(read(REAL_ROWS, id));
    for (const [got, key] of [[feesMedian, 'fees'], [usersMedian, 'users']] as const) {
      const [before, recent] = [middle(rows.slice(0, 28).map((row) => row[key])), middle(rows.slice(28).map((row) => row[key]))];
      expect(got.recent).toBeCloseTo(recent, 6);
      expect(got.before).toBeCloseTo(before, 6);
      expect(got.change).toBeCloseTo(recent / before - 1, 10);
    }
    const weeks = rows.slice(0, 29).map((_, i) => rows.slice(i, i + 7).reduce((sum, row) => sum + row.fees, 0));
    expect(best!.fees).toBeCloseTo(Math.max(...weeks), 6);
    expect(best!.from).toBe(rows[weeks.indexOf(Math.max(...weeks))].day);
    expect(best!.share).toBeCloseTo(Math.max(...weeks) / totalFees, 10);
    expect(best!.evenShare).toBeCloseTo(0.2, 10);
  });

  it('says how the fees of every builder followed moved over the same days', () => {
    const perDay = [...new Set(REAL_ROWS.map((row) => row.day))].sort().map((day) => REAL_ROWS.filter((row) => row.day === day).reduce((sum, row) => sum + row.fees, 0));
    expect(data.allFeesMedian.change).toBeCloseTo(middle(perDay.slice(28)) / middle(perDay.slice(0, 28)) - 1, 10);
  });

  it('reads a day without a row as 0 when other builders have one, and as missing when nobody has', () => {
    const idle = dataOf(read(REAL_ROWS.filter((row) => !(row.builderId === 1 && row.day === '2026-12-01'))));
    expect([idle.fees[16], idle.users[16], idle.daysRead]).toEqual([0, 0, 35]);
    const missed = dataOf(read(REAL_ROWS.filter((row) => row.day !== '2026-12-01')));
    expect([missed.fees[16], missed.users[16], missed.daysRead]).toEqual([null, null, 34]);
    // No run of seven days crosses the missing one.
    expect(missed.best!.from > '2026-12-01' || missed.best!.to < '2026-12-01').toBe(true);
  });

  it('leaves out a day that was not read whole, by the rule of the Trends page', () => {
    // On 15 December only one small builder has its row yet: that is not a day where the others earned nothing.
    const small = Math.min(...REAL_ROWS.filter((row) => row.day === '2026-12-15' && row.builderId !== 1).map((row) => row.fees));
    const cut = REAL_ROWS.filter((row) => row.day !== '2026-12-15' || row.fees === small).map((row) => (row.day === '2026-12-15' ? { ...row, fees: 1 } : row));
    const holed = dataOf(read(cut));
    const slot = holed.days.indexOf('2026-12-15');
    expect([holed.fees[slot], holed.users[slot], holed.daysRead]).toEqual([null, null, 34]);
    const perDay = holed.days.slice(28, 35).filter((day) => day !== '2026-12-15').map((day) => REAL_ROWS.filter((row) => row.day === day).reduce((sum, row) => sum + row.fees, 0));
    expect(holed.allFeesMedian.recent).toBeCloseTo(middle(perDay), 6);
  });

  it('leaves out a day that was not read whole for the builder that has its row too', () => {
    // On 15 December the row of builder 1 is the only one, and far under the days before: a part of a day, not its figure.
    const part = REAL_ROWS.filter((row) => row.day !== '2026-12-15' || row.builderId === 1).map((row) => (row.day === '2026-12-15' ? { ...row, fees: 1, users: 1 } : row));
    const got = dataOf(read(part));
    const at = got.days.indexOf('2026-12-15');
    expect([got.fees[at], got.users[at], got.daysRead]).toEqual([null, null, 34]);
    expect(got.totalFees).toBeCloseTo(own.filter((row) => row.day !== '2026-12-15').reduce((sum, row) => sum + row.fees, 0), 4);
    // The same days are left out of the median of this builder and of the one of every builder.
    const week = own.slice(28).filter((row) => row.day !== '2026-12-15').map((row) => row.fees);
    expect(got.feesMedian.recent).toBeCloseTo(middle(week), 6);
  });

  it('starts a new builder on its first day, and compares nothing on a few days', () => {
    const fresh = dataOf(read(REAL_ROWS.filter((row) => row.builderId !== 1 || row.day >= '2026-12-08')));
    expect([fresh.days[0], fresh.firstDay, fresh.daysRead]).toEqual(['2026-12-08', '2026-12-08', 12]);
    expect(fresh.feesMedian.recent).not.toBeNull();
    expect(fresh.feesMedian).toMatchObject({ before: null, change: null });
    expect(fresh.best).toBeNull();
  });

  it('gives the new users and the volume of the same days, missing where the fees are', () => {
    expect([...data.newUsers]).toEqual([...own.map((row) => row.newUsers), null]);
    expect([...data.volume]).toEqual([...own.map((row) => row.volume), null]);
    const idle = dataOf(read(REAL_ROWS.filter((row) => !(row.builderId === 1 && row.day === '2026-12-01'))));
    expect([idle.newUsers[16], idle.volume[16]]).toEqual([0, 0]);
  });

  it('adds its fees up by month since its first day, and says which months are short', () => {
    const feesOf = (month: string) => own.filter((row) => row.day.startsWith(month)).reduce((sum, row) => sum + row.fees, 0);
    expect(data.months.map(({ month, days, daysRead, whole }) => [month, days, daysRead, whole])).toEqual([['2026-11', 16, 16, false], ['2026-12', 19, 19, false]]);
    data.months.forEach((row) => expect(row.fees).toBeCloseTo(feesOf(row.month), 6));

    // A longer life, with a month over: SYNTHETIC days made from the recorded ones, moved back by 35 and 70 days.
    const back = (days: number) => REAL_ROWS.map((row) => ({ ...row, day: new Date(Date.parse(row.day) - days * 86_400_000).toISOString().slice(0, 10) }));
    const long = [...back(70), ...back(35), ...REAL_ROWS];
    expect(dataOf(read(long)).months.map(({ month, days, daysRead, whole }) => [month, days, daysRead, whole])).toEqual([
      ['2026-09', 25, 25, false],
      ['2026-10', 31, 31, true],
      ['2026-11', 30, 30, true],
      ['2026-12', 19, 19, false],
    ]);
    // A day nobody has a row for makes its month short, never low: it says so.
    const missed = dataOf(read(long.filter((row) => row.day !== '2026-10-10'))).months[1];
    expect([missed.days, missed.daysRead, missed.whole]).toEqual([31, 30, false]);
    // A month no day of which was read has no figure, not 0; one without a fill of this builder is a true 0.
    expect(dataOf(read(long.filter((row) => !row.day.startsWith('2026-10')))).months[1]).toMatchObject({ month: '2026-10', fees: null, daysRead: 0 });
    expect(dataOf(read(long.filter((row) => row.builderId !== 1 || !row.day.startsWith('2026-10')))).months[1]).toMatchObject({ month: '2026-10', fees: 0, daysRead: 31 });
  });

  it('gives no history, with its reason, for a builder not followed, never read, far behind or not read', () => {
    const reasonOf = (own: BuilderOwnDays | null, closed = CLOSED) => blockOf(own, closed).reasons;
    expect(reasonOf({ readAt: HISTORY_AT, tracked: false, cursor: null, firstDay: null, rows: [], all: [], months: [], monthDays: [] })).toEqual([BUILDER_CODES_REASON.NOT_TRACKED]);
    expect(reasonOf(read([], 1, null))).toEqual([BUILDER_CODES_REASON.HISTORY_EMPTY]);
    expect(blockOf(read(), '2027-01-02').status).toBe('ok');
    expect(reasonOf(read(), '2027-01-03')).toEqual([BUILDER_CODES_REASON.HISTORY_BEHIND]);
    expect(reasonOf(null)).toEqual([BUILDER_CODES_REASON.HISTORY_NOT_READ]);
    expect(blockOf(read(), CLOSED, HISTORY_AT + 3 * 60_000 + 1)).toMatchObject({ status: 'stale', reasons: [BUILDER_CODES_REASON.HISTORY_STALE] });
  });
});

describe('the read of the table', () => {
  const address = REAL_BUILDERS[0].address;
  const make = (history: BuilderCodesBuilderDeps['history']) => {
    const clock = { now: HISTORY_AT };
    const inputs = { builder: async () => null, builderUsers: async () => null, statsAll: async () => null } as unknown as BuilderCodesBuilderDeps['inputs'];
    const service = new BuilderCodesBuilderService({ inputs, history, enabled: () => true, withheld: () => new Set(), now: () => clock.now });
    return { service, clock };
  };
  const historyIn = (answer: { json: string } | null) => (JSON.parse(answer!.json) as { data: { history: { status: string; readAt: number } } }).data.history;

  it('asks once a minute per address, whatever the window, with yesterday as the last day', async () => {
    const history = jest.fn(async () => read());
    const { service, clock } = make(history);
    await Promise.all([service.get(address, '30d'), service.get(address.toUpperCase().replace('0X', '0x'), '24h')]);
    expect(history.mock.calls).toEqual([[address, CLOSED]]);
    clock.now += 61_000;
    await service.get(address, '30d');
    expect(history).toHaveBeenCalledTimes(2);
  });

  it('keeps the last read, with its date, when the table fails, and answers nothing without any', async () => {
    let down = false;
    const { service, clock } = make(async () => {
      if (down) throw new Error('timeout');
      return read();
    });
    await service.get(address, '30d');
    down = true;
    clock.now += 4 * 60_000;
    expect(historyIn(await service.get(address, '30d'))).toMatchObject({ status: 'stale', readAt: HISTORY_AT });
    const never = make(async () => { throw new Error('timeout'); });
    expect(await never.service.get(address, '30d')).toBeNull();
  });
});
