/**
 * The statements of `hype_fund_day` on a real Postgres: the migration, a day written and read back as it was, a whole day
 * never overwritten, a day read in part replaced with its credits added, and the detail only where it is asked.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../src/core/redis.service', () => ({ redisService: {} }));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { HypeFundDayRepository } from '../../src/repositories/prisma/hype-fund-day.repository';
import type { FundDayRow } from '../../src/services/hype/hype.fund';
import { recorded } from '../fixtures/hype/answers';
import { disconnect, x } from './helpers';

const repo = new HypeFundDayRepository(prismaHistorical, prismaHistorical);
const days = recorded().fundRows.filter((row) => row.detail !== null);

beforeEach(() => x('TRUNCATE hype_fund_day'));
afterAll(disconnect);

it('reads back the recorded days as they were written, the detail from the day asked on', async () => {
  for (const row of [...days].reverse()) expect(await repo.save(row)).toBe(true);
  const back = await repo.readDays('2026-12-20', { timeoutMs: 5_000 });
  expect(back).toEqual(days.map((row): FundDayRow => (row.day >= '2026-12-20' ? row : { ...row, detail: null })));
  expect((await repo.storedDays())[0]).toEqual({ day: '2026-12-04', complete: true, source: 'hyperliquid' });
});

it('replaces a day read in part, adding what it had cost, and never a whole one', async () => {
  const [day] = days;
  await repo.save({ ...day, complete: false, usd: 1, source: 'hypedexer', credits: 40 });
  expect(await repo.save({ ...day, source: 'hypedexer', credits: 102 })).toBe(true);
  expect(await repo.save({ ...day, usd: 5, credits: 7 })).toBe(false);
  expect(await repo.readDays('2027-01-01')).toMatchObject([{ day: day.day, usd: day.usd, complete: true, credits: 142 }]);
  expect(await repo.creditsSpent()).toBe(142);
});

it('stores a day without a buy: no first nor last time', async () => {
  const [day] = days;
  await repo.save({ ...day, hype: 0, usd: 0, fills: 0, firstFillAt: null, lastFillAt: null });
  expect(await repo.readDays('2027-01-01')).toMatchObject([{ fills: 0, firstFillAt: null, lastFillAt: null }]);
});
