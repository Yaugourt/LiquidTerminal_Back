/** The statements of `stable_reserve_day` on a real Postgres: the migration, a day written once and read back as it was. */
jest.mock('../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../src/core/redis.service', () => ({ redisService: {} }));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { StableReserveDayRepository } from '../../src/repositories/prisma/stable-reserve-day.repository';
import type { ReserveDay } from '../../src/services/stable/stable.yield';
import { disconnect, x } from './helpers';

const repo = new StableReserveDayRepository(prismaHistorical, prismaHistorical);
const day: ReserveDay = { day: '2026-12-22', treasury: 4825125787.259091, linkedContract: 536125087.473233, usdcSupply: 5505781496.61996, blockNumber: 54587712, blockAt: 1797950059000, readAt: 1797950060082 };

beforeEach(() => x('TRUNCATE stable_reserve_day'));
afterAll(disconnect);

it('reads the days back as they were written, oldest first', async () => {
  expect(await repo.readDays({ timeoutMs: 5_000 })).toEqual([]);
  expect(await repo.save(day)).toBe(true);
  expect(await repo.save({ ...day, day: '2026-12-21' })).toBe(true);
  expect(await repo.readDays()).toEqual([{ ...day, day: '2026-12-21' }, day]);
});

it('never overwrites a day', async () => {
  await repo.save(day);
  expect(await repo.save({ ...day, treasury: 1 })).toBe(false);
  expect(await repo.readDays()).toEqual([day]);
  expect([await repo.has('2026-12-22'), await repo.has('2026-12-23')]).toEqual([true, false]);
});
