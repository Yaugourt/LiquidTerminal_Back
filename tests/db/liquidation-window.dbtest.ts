/**
 * The liquidation windows on a real Postgres: a row dated in the future (the provider's
 * multiplied `time_ms`, years ahead) is left out of the stats, the chart and the top, in a
 * single-window read and in a several-window read, whatever the lower bound.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { PrismaHistoricalLiquidationRepository } from '../../src/repositories/prisma/prisma.historical.repository';
import { A, H, disconnect, x } from './helpers';

const repo = new PrismaHistoricalLiquidationRepository();
const HOUR_MS = 3_600_000;

async function insert(tid: number, timeMs: number, notional: number): Promise<void> {
  await x(
    `INSERT INTO raw_liquidations
       (tid, time, time_ms, coin, hash, liquidated_user, size_total, notional_total, fill_px_vwap, mark_px,
        method, fee_total_liquidated, liquidators, liquidator_count, liq_dir, raw_data)
     VALUES ($1, to_timestamp($2 / 1000.0), $2, 'ZEC', $3, $4, 1, $5, 490, 490, 'market', 0, '{}', 1, 'Long', '{}'::jsonb)`,
    tid,
    timeMs,
    H(tid),
    A(tid),
    notional
  );
}

beforeEach(async () => {
  await x('TRUNCATE raw_liquidations');
  const now = Date.now();
  await insert(1, now - HOUR_MS / 2, 1_000);
  // Years ahead: 2252, the way the provider's multiplied rows land.
  await insert(2, 8_907_448_856_970, 2_000_000);
});

afterAll(async () => {
  await x('TRUNCATE raw_liquidations');
  await disconnect();
});

describe('windows of raw_liquidations', () => {
  const since = (): Date => new Date(Date.now() - HOUR_MS);

  it('stats count the row of today only', async () => {
    const stats = await repo.getStats(since());
    expect(stats.liquidationsCount).toBe(1);
    expect(stats.maxLiq_USD).toBe(1_000);
  });

  it('stats for several windows count the row of today only', async () => {
    const byPeriod = await repo.getStatsForPeriods([{ key: '1h', since: since() }]);
    expect(byPeriod.get('1h')?.maxLiq_USD).toBe(1_000);
  });

  it('chart buckets hold the row of today only', async () => {
    const buckets = await repo.getChart(since(), 15);
    expect(buckets.reduce((n, b) => n + b.total_count, 0)).toBe(1);
  });

  it('chart buckets for several windows hold the row of today only', async () => {
    const byPeriod = await repo.getChartForPeriods([{ key: '1h', since: since(), bucketSizeMinutes: 15 }]);
    expect((byPeriod.get('1h') ?? []).reduce((n, b) => n + b.total_count, 0)).toBe(1);
  });

  it('top lists the row of today only', async () => {
    const top = await repo.getTopEvents(since(), 0, 10);
    expect(top.map((l) => l.tid)).toEqual([1]);
  });
});
