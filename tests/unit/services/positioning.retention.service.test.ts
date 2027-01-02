/** The daily deletion: bounded batches, the lock, the switch, and what a failure does. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { POSITIONING_DELETE_BATCH, POSITIONING_KEEP_DAYS, POSITIONING_MAX_BATCHES, POSITIONING_RETENTION_LOCK } from '../../../src/constants/perps.positioning';
import { PositioningRetentionService } from '../../../src/services/positioning/positioning.retention.service';

const NOW = Date.UTC(2026, 11, 8, 10, 25, 0);
const DAY = 86_400_000;

function harness(coinCounts: number[], cohortCounts: number[]) {
  const deleteCoinRowsOlderThan = jest.fn(async () => coinCounts.shift() ?? 0);
  const clearCohortsOlderThan = jest.fn(async () => cohortCounts.shift() ?? 0);
  const lock = jest.fn(async (_key: string, _ttl: number, fn: () => Promise<void>) => {
    await fn();
    return true;
  });
  const service = new PositioningRetentionService({ repository: { deleteCoinRowsOlderThan, clearCohortsOlderThan }, lock: lock as never, now: () => NOW });
  return { service, deleteCoinRowsOlderThan, clearCohortsOlderThan, lock };
}

beforeEach(() => {
  delete process.env.PERPS_POSITIONING_ENABLED;
});

describe('the retention run', () => {
  it('deletes what is older than 400 days, to the hour, under the lock', async () => {
    const { service, deleteCoinRowsOlderThan, clearCohortsOlderThan, lock } = harness([5], [7]);
    expect(await service.run()).toBe(12);
    const before = Date.UTC(2026, 11, 8, 10, 0, 0) - POSITIONING_KEEP_DAYS * DAY;
    expect(deleteCoinRowsOlderThan).toHaveBeenCalledWith(before, POSITIONING_DELETE_BATCH);
    expect(clearCohortsOlderThan).toHaveBeenCalledWith(before, POSITIONING_DELETE_BATCH);
    expect(lock.mock.calls[0][0]).toBe(POSITIONING_RETENTION_LOCK);
    expect(POSITIONING_KEEP_DAYS).toBe(400);
  });

  it('goes on while a batch is full, and stops at the first short one', async () => {
    const { service, deleteCoinRowsOlderThan } = harness([POSITIONING_DELETE_BATCH, POSITIONING_DELETE_BATCH, 10, 999], []);
    await service.run();
    expect(deleteCoinRowsOlderThan).toHaveBeenCalledTimes(3);
  });

  it('never runs more batches than its bound', async () => {
    const full = Array.from({ length: POSITIONING_MAX_BATCHES + 50 }, () => POSITIONING_DELETE_BATCH);
    const { service, deleteCoinRowsOlderThan } = harness(full, []);
    await service.run();
    expect(deleteCoinRowsOlderThan).toHaveBeenCalledTimes(POSITIONING_MAX_BATCHES);
  });

  it('does nothing when the page is switched off', async () => {
    process.env.PERPS_POSITIONING_ENABLED = 'false';
    const { service, deleteCoinRowsOlderThan, lock } = harness([5], [5]);
    expect(await service.run()).toBe(0);
    expect(lock).not.toHaveBeenCalled();
    expect(deleteCoinRowsOlderThan).not.toHaveBeenCalled();
  });

  it('does nothing when another instance holds the lock', async () => {
    const { service, deleteCoinRowsOlderThan, lock } = harness([5], [5]);
    lock.mockResolvedValue(false);
    expect(await service.run()).toBe(0);
    expect(deleteCoinRowsOlderThan).not.toHaveBeenCalled();
  });

  it('never throws: a failed statement ends the run and says so', async () => {
    const { service, deleteCoinRowsOlderThan } = harness([], []);
    deleteCoinRowsOlderThan.mockRejectedValue(new Error('no such table'));
    await expect(service.run()).resolves.toBe(0);
  });
});
