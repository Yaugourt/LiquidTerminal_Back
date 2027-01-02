/**
 * The liquidated wallets of a window on a real Postgres: the counts, and the hours of the window that hold a liquidation,
 * counted back from now (an hour with none is one the table did not record).
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { readLiquidated } from '../../src/services/traders/traders.liquidated.reader';
import { A, H, disconnect, x } from './helpers';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 20, 10, 30);
const SINCE = NOW - 24 * HOUR;

async function insert(tid: number, timeMs: number, user: number, notional: number): Promise<void> {
  await x(
    `INSERT INTO raw_liquidations
       (tid, time, time_ms, coin, hash, liquidated_user, size_total, notional_total, fill_px_vwap, mark_px,
        method, fee_total_liquidated, liquidators, liquidator_count, liq_dir, raw_data)
     VALUES ($1, to_timestamp($2 / 1000.0), $2, 'ZEC', $3, $4, 1, $5, 490, 490, 'market', 0, '{}', 1, 'Long', '{}'::jsonb)`,
    tid,
    timeMs,
    H(tid),
    A(user),
    notional
  );
}

beforeEach(() => x('TRUNCATE raw_liquidations'));
afterAll(async () => {
  await x('TRUNCATE raw_liquidations');
  await disconnect();
});

describe('readLiquidated', () => {
  it('counts every hour of a window that is whole, its two ends included', async () => {
    for (let i = 0; i < 24; i += 1) await insert(i, NOW - i * HOUR - HOUR / 2, i, 100);
    await insert(100, NOW, 0, 100);
    await insert(101, SINCE, 0, 100);
    const read = await readLiquidated(new Date(SINCE), new Date(NOW));
    expect(read).toMatchObject({ newestAt: NOW, hoursStored: 24, counts: { events: 26, wallets: 24, walletsRepeat: 1 } });
  });

  it('leaves out the hours with no row, and a row with no amount fills none', async () => {
    await insert(1, NOW - HOUR / 2, 1, 100);
    await insert(2, NOW - HOUR / 4, 2, 100);
    await insert(3, NOW - 5.5 * HOUR, 3, 100);
    await insert(4, NOW - 8.5 * HOUR, 4, 0);
    expect((await readLiquidated(new Date(SINCE), new Date(NOW))).hoursStored).toBe(2);
  });

  it('gives no hour and no time for an empty window', async () => {
    expect(await readLiquidated(new Date(SINCE), new Date(NOW))).toMatchObject({ newestAt: null, hoursStored: 0, counts: { events: 0 } });
  });
});
