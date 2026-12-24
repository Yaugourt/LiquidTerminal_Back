/** The daily deletion of the Liquidity tab's hourly rows: the 400-day cut, batches of 10,000 until a short one, one instance under the lock, and the page's switch. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import { LIQUIDITY_DELETE_BATCH, LIQUIDITY_KEEP_DAYS, LIQUIDITY_MAX_BATCHES, LIQUIDITY_RETENTION_LOCK } from '../../../src/constants/perps.liquidity';
import { PerpsLiquidityRetentionService, type LiquidityRetentionDeps } from '../../../src/services/perps/perps.liquidity.retention.service';

const NOW = Date.UTC(2026, 11, 8, 10, 30);
const DAY = 86_400_000;

function service(deleted: number[], lockHeld = false) {
  const deleteOlderThan = jest.fn(async () => deleted.shift() ?? 0);
  const lock = jest.fn(async (_key: string, _ttl: number, run: () => Promise<void>) => {
    if (lockHeld) return false;
    await run();
    return true;
  });
  const deps: LiquidityRetentionDeps = { repository: { deleteOlderThan }, lock: lock as unknown as LiquidityRetentionDeps['lock'], now: () => NOW };
  return { svc: new PerpsLiquidityRetentionService(deps), deleteOlderThan, lock };
}

beforeEach(() => delete process.env.PERPS_LIQUIDITY_ENABLED);

describe('the daily deletion', () => {
  it('cuts at the start of the hour 400 days back, and stops at the first short batch', async () => {
    const { svc, deleteOlderThan, lock } = service([10_000, 10_000, 1_234]);
    expect(await svc.run()).toBe(21_234);
    expect(deleteOlderThan).toHaveBeenCalledTimes(3);
    expect(deleteOlderThan).toHaveBeenCalledWith(Date.UTC(2026, 11, 8, 10) - LIQUIDITY_KEEP_DAYS * DAY, LIQUIDITY_DELETE_BATCH);
    expect(lock.mock.calls[0][0]).toBe(LIQUIDITY_RETENTION_LOCK);
  });

  it('is bounded: a table that never runs short is left for tomorrow after the bound', async () => {
    const { svc, deleteOlderThan } = service(Array.from({ length: LIQUIDITY_MAX_BATCHES + 50 }, () => 10_000));
    await svc.run();
    expect(deleteOlderThan).toHaveBeenCalledTimes(LIQUIDITY_MAX_BATCHES);
  });

  it('does nothing when another instance holds the lock, and nothing when the page is off', async () => {
    const held = service([5], true);
    expect(await held.svc.run()).toBe(0);
    expect(held.deleteOlderThan).not.toHaveBeenCalled();
    process.env.PERPS_LIQUIDITY_ENABLED = 'false';
    const off = service([5]);
    expect(await off.svc.run()).toBe(0);
    expect(off.lock).not.toHaveBeenCalled();
  });

  it('never throws: a failed delete is logged and the run answers with what it did', async () => {
    const deleteOlderThan = jest.fn().mockResolvedValueOnce(10_000).mockRejectedValueOnce(new Error('db down'));
    const svc = new PerpsLiquidityRetentionService({
      repository: { deleteOlderThan },
      lock: (async (_k: string, _t: number, run: () => Promise<void>) => { await run(); return true; }) as unknown as LiquidityRetentionDeps['lock'],
      now: () => NOW,
    });
    await expect(svc.run()).resolves.toBe(10_000);
  });

  it('starts no timer while the page is off', () => {
    process.env.PERPS_LIQUIDITY_ENABLED = 'false';
    const timeout = jest.spyOn(global, 'setTimeout');
    service([]).svc.startPolling();
    expect(timeout).not.toHaveBeenCalled();
    timeout.mockRestore();
  });
});
