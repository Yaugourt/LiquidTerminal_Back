/** The statements of `priority_payer_day` and `validator_stake_day` on a real Postgres: the migration, days written once and read back. */
jest.mock('../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../src/core/redis.service', () => ({ redisService: {} }));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { PriorityPayerDayRepository } from '../../src/repositories/prisma/priority-payer-day.repository';
import { ValidatorStakeDayRepository } from '../../src/repositories/prisma/validator-stake-day.repository';
import { A, disconnect, x } from './helpers';

beforeEach(() => x('TRUNCATE priority_payer_day, validator_stake_day, validator_register_day'));
afterAll(disconnect);

describe('priority_payer_day', () => {
  const repo = new PriorityPayerDayRepository(prismaHistorical, prismaHistorical);
  const day = { day: '2026-12-28', readAt: 1798503000123, rows: [{ address: A(2), hype: 442.12345678, fills: 81_234 }, { address: A(1), hype: 0.0005, fills: 1 }] };

  it('reads the days back as they were written, the largest payer first', async () => {
    expect(await repo.readDays('2026-01-01', { timeoutMs: 5_000 })).toEqual([]);
    expect(await repo.save(day)).toBe(true);
    expect(await repo.save({ ...day, day: '2026-12-27', rows: [...day.rows].reverse() })).toBe(true);
    expect(await repo.readDays('2026-01-01')).toEqual([{ ...day, day: '2026-12-27' }, day]);
    expect(await repo.readDays('2026-12-28')).toEqual([day]);
  });
  it('never overwrites a day, nor adds a payer to it', async () => {
    await repo.save(day);
    expect(await repo.save({ ...day, rows: [{ address: A(3), hype: 1, fills: 1 }] })).toBe(false);
    expect(await repo.save({ ...day, day: '2026-12-26', rows: [] })).toBe(false);
    expect(await repo.readDays('2026-01-01')).toEqual([day]);
    expect([await repo.has('2026-12-28'), await repo.has('2026-12-26')]).toEqual([true, false]);
  });
});

describe('validator_stake_day', () => {
  const repo = new ValidatorStakeDayRepository(prismaHistorical, prismaHistorical);
  const day = { day: '2026-12-20', readAt: 1797810000000, rows: [{ validator: A(1), stake: 54144224.50437849, apr: 0.0219, uptime: 0.999 }, { validator: A(2), stake: 48.0651982, apr: null, uptime: null }] };

  it('gives the days back with no status and no commission', async () => {
    expect(await repo.save(day)).toBe(true);
    expect(await repo.save(day)).toBe(false);
    expect(await repo.readDays('2026-12-01', { timeoutMs: 5_000 })).toEqual([{ day: day.day, readAt: day.readAt, rows: day.rows.map(({ validator, stake }) => ({ validator, stake, status: null, commission: null })) }]);
  });
  it('knows the days of both tables, once each', async () => {
    await repo.save(day);
    for (const known of ['2026-12-20', '2026-12-23']) await x(`INSERT INTO validator_register_day VALUES ('${known}', '${A(1)}', 1, 'active', 0, now())`);
    expect(await repo.knownDays('2026-12-01')).toEqual(['2026-12-20', '2026-12-23']);
    expect(await repo.knownDays('2026-12-21')).toEqual(['2026-12-23']);
  });
});
