/** `GET /stablecoins/flows/history`: what the table is asked, how its hours become days, and what the answer says without them. */
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { DAY_MS, HOUR_MS } from '../../../src/constants/stable';
import { stableFlowsHistorySchema } from '../../../src/contracts/stable/flows-history';
import { StableFlowHourlyRepository, type StableFlowKeptHour } from '../../../src/repositories/prisma/stable-flow-hourly.repository';
import { flowsHistory, flowsHistoryFrom, StableFlowsHistoryService } from '../../../src/services/stable/stable.flows-history.service';
import { depsOf, FIXTURES, NOW } from '../../fixtures/stable/flows-history.SYNTHETIC';

const MINUTE = 60_000;
const hour = (hourMs: number, inUsd = 10, outUsd = 4): StableFlowKeptHour => ({ hourMs, inUsd, inCredits: 2, linkedUsd: inUsd / 2, outUsd, outSends: 1 });
const dataOf = async (service: StableFlowsHistoryService) => stableFlowsHistorySchema.parse(JSON.parse((await service.history()).json).data);

describe('StableFlowHourlyRepository.readSince', () => {
  it('asks the kept hours from a time on, oldest first and bounded, without the accounts', async () => {
    const hourStart = new Date('2027-01-02T03:00:00Z');
    const findMany = jest.fn(async () => [{ hourStart, inUsd: 10, inCredits: 2, linkedUsd: 5, outUsd: 4, outSends: 1 }]);
    const repository = new StableFlowHourlyRepository({ stableFlowHourly: { findMany } } as never);

    expect(await repository.readSince(Date.UTC(2027, 0, 1), 2_160)).toEqual([hour(hourStart.getTime())]);
    expect(findMany).toHaveBeenCalledWith({
      where: { hourStart: { gte: new Date('2027-01-01T00:00:00Z') } },
      orderBy: { hourStart: 'asc' },
      take: 2_160,
      select: { hourStart: true, inUsd: true, inCredits: true, linkedUsd: true, outUsd: true, outSends: true },
    });
  });
});

describe('flowsHistory', () => {
  const midnight = Date.UTC(2027, 0, 3);

  it('cuts the days at midnight UTC and counts the hours each one has', () => {
    const data = flowsHistory([hour(midnight - HOUR_MS), hour(midnight), hour(midnight + 5 * HOUR_MS)], midnight + 6 * HOUR_MS);
    expect(data.days).toEqual([
      { day: '2027-01-02', hours: 1, inUsd: 10, outUsd: 4, netUsd: 6, linkedUsd: 5, credits: 2, sends: 1 },
      { day: '2027-01-03', hours: 2, inUsd: 20, outUsd: 8, netUsd: 12, linkedUsd: 10, credits: 4, sends: 2 },
    ]);
    expect([data.since, data.keptHours]).toEqual(['2027-01-02', 3]);
  });

  it('leaves a missing hour and a missing day out, never at zero', () => {
    const data = flowsHistory([hour(midnight - DAY_MS), hour(midnight + DAY_MS + HOUR_MS)], midnight + DAY_MS + 2 * HOUR_MS);
    expect(data.days.map(({ day }) => day)).toEqual(['2027-01-02', '2027-01-04']);
    expect(data.hours.map(({ at }) => at)).toEqual([midnight - DAY_MS, midnight + DAY_MS + HOUR_MS]);
  });

  it('gives a negative net when more left than entered, to the cent', () => {
    const data = flowsHistory([hour(midnight, 0.1, 1.004), hour(midnight + HOUR_MS, 0.2, 1)], midnight + 2 * HOUR_MS);
    expect(data.days[0]).toMatchObject({ inUsd: 0.3, outUsd: 2, netUsd: -1.7 });
    expect(data.hours[1]).toEqual({ at: midnight + HOUR_MS, inUsd: 0.2, outUsd: 1, netUsd: -0.8, linkedUsd: 0.1 });
  });

  it('gives one by one the last 168 whole hours only, while the days keep the older ones', () => {
    const now = midnight + 30 * MINUTE;
    const data = flowsHistory([hour(midnight - 169 * HOUR_MS), hour(midnight - 168 * HOUR_MS), hour(midnight - HOUR_MS)], now);
    expect(data.hours.map(({ at }) => at)).toEqual([midnight - 168 * HOUR_MS, midnight - HOUR_MS]);
    expect(data.keptHours).toBe(3);
  });

  it('starts 89 days before the running one, at midnight', () => {
    expect(flowsHistoryFrom(midnight)).toBe(midnight - 89 * DAY_MS);
    expect(flowsHistoryFrom(midnight + DAY_MS - 1)).toBe(midnight - 89 * DAY_MS);
    expect(flowsHistoryFrom(midnight - 1)).toBe(midnight - 90 * DAY_MS);
  });

  it('holds 90 full days under the contract', async () => {
    const now = midnight + 23 * HOUR_MS + 59 * MINUTE;
    const rows = Array.from({ length: 100 * 24 }, (_, i) => hour(midnight + DAY_MS - (101 * 24 - i) * HOUR_MS));
    const data = (await dataOf(new StableFlowsHistoryService({ ...depsOf(() => rows), now: () => now }))).data!;
    expect(data.days.length).toBeLessThanOrEqual(90);
    expect(data.days[0].day >= '2026-10-06').toBe(true);
    expect(data.keptHours).toBe(data.days.reduce((sum, { hours }) => sum + hours, 0));
  });

  it('is empty, with no first day, while nothing is kept', () => {
    expect(flowsHistory([], NOW)).toEqual({ since: null, keptHours: 0, days: [], hours: [] });
  });
});

describe('StableFlowsHistoryService', () => {
  const setup = () => {
    const clock = { now: NOW };
    const state = { down: false };
    const hours = jest.fn(async (fromMs: number) => {
      if (state.down) throw new Error('no database');
      return [hour(fromMs)];
    });
    const enabled = jest.fn(() => true);
    return { clock, state, hours, enabled, service: new StableFlowsHistoryService({ hours, enabled, now: () => clock.now }) };
  };

  it('reads the table once for 5 minutes, whoever asks', async () => {
    const { clock, hours, service } = setup();
    await Promise.all([service.history(), service.history()]);
    clock.now += 5 * MINUTE - 1;
    await service.history();
    expect(hours.mock.calls).toEqual([[flowsHistoryFrom(NOW), 2_160]]);
    clock.now += 1;
    await service.history();
    expect(hours).toHaveBeenCalledTimes(2);
  });

  it('reads nothing while the record is switched off', async () => {
    const { hours, enabled, service } = setup();
    enabled.mockReturnValue(false);
    expect(await dataOf(service)).toEqual({ status: 'unavailable', readAt: null, readTo: null, reasons: ['STABLE_FLOWS_HISTORY_OFF'], data: null });
    expect(hours).not.toHaveBeenCalled();
  });

  it('says the table cannot be read, and tries again a minute later', async () => {
    const { clock, state, hours, service } = setup();
    state.down = true;
    expect(await dataOf(service)).toEqual({ status: 'unavailable', readAt: null, readTo: null, reasons: ['STABLE_FLOWS_NO_DATA'], data: null });
    state.down = false;
    clock.now += MINUTE - 1;
    expect((await dataOf(service)).status).toBe('unavailable');
    clock.now += 1;
    expect((await dataOf(service)).status).toBe('ok');
    expect(hours).toHaveBeenCalledTimes(2);
  });

  it('keeps the last reading when the table stops answering, and marks it old after an hour', async () => {
    const { clock, state, service } = setup();
    expect((await dataOf(service)).readAt).toBe(NOW);
    state.down = true;
    clock.now += 60 * MINUTE;
    expect(await dataOf(service)).toMatchObject({ status: 'ok', readAt: NOW, reasons: [] });
    clock.now += 1;
    expect(await dataOf(service)).toMatchObject({ status: 'stale', readAt: NOW, reasons: ['STABLE_COPY_STALE'] });
  });
});

describe('the SYNTHETIC answers', () => {
  it.each(FIXTURES.map(({ file, make }) => [file, make] as const))('%s is what the service answers, under its contract', async (file, make) => {
    const stored = readFileSync(join(__dirname, '../../fixtures/stable', file), 'utf8');
    expect(`${await make()}\n`).toBe(stored);
    stableFlowsHistorySchema.parse(JSON.parse(stored).data);
  });

  it('refuses a field the contract does not name', () => {
    const { data } = JSON.parse(readFileSync(join(__dirname, '../../fixtures/stable/flows-history.SYNTHETIC.ok.json'), 'utf8'));
    expect(stableFlowsHistorySchema.safeParse({ ...data, more: 1 }).success).toBe(false);
    expect(stableFlowsHistorySchema.safeParse({ ...data, data: { ...data.data, inAccounts: 1 } }).success).toBe(false);
    expect(stableFlowsHistorySchema.safeParse({ ...data, data: null }).success).toBe(false);
  });
});
