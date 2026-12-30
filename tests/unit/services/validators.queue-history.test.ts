/** `GET /validators/queue/history`: what the table is asked, and what the answer says without it. */
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { validatorsQueueHistorySchema } from '../../../src/contracts/validators/queue-history';
import { readValidatorQueueDays, type ValidatorQueueDayRow } from '../../../src/repositories/prisma/daily-records.repository';
import { ValidatorsQueueHistoryService } from '../../../src/services/validators/validators.queue-history.service';
import { FIXTURES, NOW } from '../../fixtures/validators/queue-history.SYNTHETIC';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const row = (day: string): ValidatorQueueDayRow => ({ day, queuedHype: 1_234.5, withdrawals: 7, addresses: 6, next24hHype: 0, readAt: Date.parse(day) + MINUTE });
const dataOf = async (service: ValidatorsQueueHistoryService) => validatorsQueueHistorySchema.parse(JSON.parse((await service.history()).json).data);

describe('readValidatorQueueDays', () => {
  it('asks the stored days from one on, oldest first and bounded, and gives numbers', async () => {
    const decimal = (value: string) => ({ toString: () => value, valueOf: () => value });
    const findMany = jest.fn(async () => [
      { day: new Date('2027-01-02T00:00:00Z'), queuedHype: decimal('1234.50000000'), withdrawals: 7, addresses: 6, next24hHype: decimal('0.00000000'), readAt: new Date('2027-01-02T00:01:00Z') },
    ]);

    expect(await readValidatorQueueDays('2027-01-01', 365, { validatorQueueDay: { findMany } } as never)).toEqual([row('2027-01-02')]);
    expect(findMany).toHaveBeenCalledWith({
      where: { day: { gte: new Date('2027-01-01T00:00:00Z') } },
      orderBy: { day: 'asc' },
      take: 365,
      select: { day: true, queuedHype: true, withdrawals: true, addresses: true, next24hHype: true, readAt: true },
    });
  });
});

describe('ValidatorsQueueHistoryService', () => {
  const setup = (rows: ValidatorQueueDayRow[] = [row('2027-01-02'), row('2027-01-04')]) => {
    const clock = { now: NOW };
    const state = { down: false };
    const days = jest.fn(async (_from: string, _limit: number) => {
      if (state.down) throw new Error('no database');
      return rows;
    });
    const enabled = jest.fn(() => true);
    return { clock, state, days, enabled, service: new ValidatorsQueueHistoryService({ days, enabled, now: () => clock.now }) };
  };

  it('gives the stored days, a missing one left out, from the first of them', async () => {
    const { service } = setup();
    expect(await dataOf(service)).toEqual({ status: 'ok', readAt: NOW, readTo: NOW, reasons: [], data: { since: '2027-01-02', days: [row('2027-01-02'), row('2027-01-04')] } });
  });

  it('asks 365 days, the running one included, on both sides of midnight', async () => {
    for (const [now, from] of [[Date.UTC(2027, 11, 31), '2027-01-01'], [Date.UTC(2027, 11, 31) - 1, '2026-12-31']] as const) {
      const { clock, days, service } = setup();
      clock.now = now;
      await service.history();
      expect(days).toHaveBeenCalledWith(from, 365);
    }
  });

  it('is ok and empty while nothing is kept', async () => {
    const { service } = setup([]);
    expect(await dataOf(service)).toMatchObject({ status: 'ok', reasons: [], data: { since: null, days: [] } });
  });

  it('reads the table once for 10 minutes, whoever asks', async () => {
    const { clock, days, service } = setup();
    await Promise.all([service.history(), service.history()]);
    clock.now += 10 * MINUTE - 1;
    await service.history();
    expect(days).toHaveBeenCalledTimes(1);
    clock.now += 1;
    await service.history();
    expect(days).toHaveBeenCalledTimes(2);
  });

  it('reads nothing while the record is switched off', async () => {
    const { days, enabled, service } = setup();
    enabled.mockReturnValue(false);
    expect(await dataOf(service)).toEqual({ status: 'unavailable', readAt: null, readTo: null, reasons: ['VALIDATORS_QUEUE_HISTORY_OFF'], data: null });
    expect(days).not.toHaveBeenCalled();
  });

  it('says the table cannot be read, then keeps the last reading once there is one', async () => {
    const { clock, state, service } = setup();
    state.down = true;
    expect(await dataOf(service)).toEqual({ status: 'unavailable', readAt: null, readTo: null, reasons: ['VALIDATORS_HISTORY_NO_DATA'], data: null });
    state.down = false;
    clock.now += MINUTE;
    expect((await dataOf(service)).status).toBe('ok');
    state.down = true;
    clock.now += DAY;
    expect(await dataOf(service)).toMatchObject({ status: 'stale', readAt: NOW + MINUTE, reasons: ['VALIDATORS_COPY_STALE'] });
  });
});

describe('the SYNTHETIC answers', () => {
  it.each(FIXTURES.map(({ file, make }) => [file, make] as const))('%s is what the service answers, under its contract', async (file, make) => {
    const stored = readFileSync(join(__dirname, '../../fixtures/validators', file), 'utf8');
    expect(`${await make()}\n`).toBe(stored);
    validatorsQueueHistorySchema.parse(JSON.parse(stored).data);
  });

  it('refuses a field the contract does not name', () => {
    const { data } = JSON.parse(readFileSync(join(__dirname, '../../fixtures/validators/queue-history.SYNTHETIC.ok.json'), 'utf8'));
    expect(validatorsQueueHistorySchema.safeParse({ ...data, more: 1 }).success).toBe(false);
    expect(validatorsQueueHistorySchema.safeParse({ ...data, data: { ...data.data, more: 1 } }).success).toBe(false);
  });
});
