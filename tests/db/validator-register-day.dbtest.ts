/** The statements of `validator_register_day` on a real Postgres: the migration, a day written once and read back as it was. */
jest.mock('../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../src/core/redis.service', () => ({ redisService: {} }));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { ValidatorRegisterDayRepository } from '../../src/repositories/prisma/validator-register-day.repository';
import type { RegisterDay } from '../../src/services/validators/validators.history';
import { A, disconnect, x } from './helpers';

const repo = new ValidatorRegisterDayRepository(prismaHistorical, prismaHistorical);
const day: RegisterDay = {
  day: '2026-12-22',
  readAt: 1797934597123,
  rows: [
    { validator: A(1), stake: 54144224.50437849, status: 'active', commission: 0.03 },
    { validator: A(2), stake: 48.0651982, status: 'jailed', commission: 0 },
  ],
};

beforeEach(() => x('TRUNCATE validator_register_day'));
afterAll(disconnect);

it('reads the days back as they were written, oldest first, from the day asked', async () => {
  expect(await repo.readDays('2026-01-01', { timeoutMs: 5_000 })).toEqual([]);
  expect(await repo.save(day)).toBe(true);
  expect(await repo.save({ ...day, day: '2026-12-21' })).toBe(true);
  expect(await repo.readDays('2026-01-01')).toEqual([{ ...day, day: '2026-12-21' }, day]);
  expect(await repo.readDays('2026-12-22')).toEqual([day]);
});

it('never overwrites a day, nor adds a validator to it', async () => {
  await repo.save(day);
  expect(await repo.save({ ...day, rows: [{ validator: A(3), stake: 1, status: 'active', commission: 0 }] })).toBe(false);
  expect(await repo.readDays('2026-01-01')).toEqual([day]);
  expect([await repo.has('2026-12-22'), await repo.has('2026-12-23')]).toEqual([true, false]);
});

it('stores nothing for an empty register', async () => {
  expect(await repo.save({ ...day, rows: [] })).toBe(false);
});
