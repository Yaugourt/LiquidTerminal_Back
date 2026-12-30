/**
 * The two statements of `GET /traders/days` on a real Postgres: the last hour of each day and nothing else, the wallets
 * counted once a day, a liquidation sent several times counted once in dollars, and the days cut at UTC midnight.
 * Every row here is made up.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { readDaySamples, readLiquidatedDays } from '../../src/services/traders/traders.days.reader';
import { A, disconnect, H, x } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const D = Date.UTC(2026, 11, 10);

let tid = 0;
async function liquidation(timeMs: number, wallet: string, notional: number, over: { hash?: string; coin?: string } = {}): Promise<void> {
  tid += 1;
  await x(
    `INSERT INTO raw_liquidations
       (tid, time, time_ms, coin, hash, liquidated_user, size_total, notional_total, fill_px_vwap, mark_px,
        method, fee_total_liquidated, liquidators, liquidator_count, liq_dir, raw_data)
     VALUES ($1, to_timestamp($2 / 1000.0), $2, $3, $4, $5, 1, $6, 100, 100, 'market', 0, '{}', 1, 'Long', '{}'::jsonb)`,
    tid,
    timeMs,
    over.coin ?? 'ZEC',
    over.hash ?? H(tid),
    wallet,
    notional
  );
}
const sample = (metric: string, timeMs: number, value: number): Promise<number> => x(`INSERT INTO metric_snapshots (metric, time, value) VALUES ($1, to_timestamp($2 / 1000.0), $3::numeric)`, metric, timeMs, value);

beforeEach(() => x('TRUNCATE raw_liquidations, metric_snapshots'));
afterAll(async () => {
  await x('TRUNCATE raw_liquidations, metric_snapshots');
  await disconnect();
});

describe('readDaySamples', () => {
  it('gives the 23:00 row of the two metrics, in order, from the day asked', async () => {
    await sample('active_users_24h', D - DAY + 23 * HOUR, 1);
    await sample('active_users_24h', D + 22 * HOUR, 2);
    await sample('active_users_24h', D + 23 * HOUR, 3);
    await sample('total_fees_24h', D + DAY + 23 * HOUR, 4.5);
    await sample('total_oi', D + 23 * HOUR, 5);
    expect(await readDaySamples(new Date(D))).toEqual([
      { metric: 'active_users_24h', time: D + 23 * HOUR, value: 3 },
      { metric: 'total_fees_24h', time: D + DAY + 23 * HOUR, value: 4.5 },
    ]);
  });
});

describe('readLiquidatedDays', () => {
  it('counts wallets, liquidations, dollars and hours by UTC day, inside the range only', async () => {
    await liquidation(D - 1, A(1), 999);
    await liquidation(D, A(1), 100);
    await liquidation(D + HOUR, A(1).toUpperCase().replace('0X', '0x'), 50);
    await liquidation(D + HOUR + 1, A(2), 25);
    await liquidation(D + 5 * HOUR, A(3), 0);
    await liquidation(D + DAY - 1, A(3), 10);
    await liquidation(D + DAY, A(4), 7);
    await liquidation(D + 2 * DAY, A(5), 999);
    expect(await readLiquidatedDays(new Date(D), new Date(D + 2 * DAY))).toEqual([
      { day: D, wallets: 3, hours: 3, events: 4, usd: 185 },
      { day: D + DAY, wallets: 1, hours: 1, events: 1, usd: 7 },
    ]);
  });

  it('counts once the dollars of a liquidation the source sent twice', async () => {
    await liquidation(D, A(1), 40, { hash: H(77) });
    await liquidation(D, A(1), 100, { hash: H(77) });
    expect(await readLiquidatedDays(new Date(D), new Date(D + DAY))).toEqual([{ day: D, wallets: 1, hours: 1, events: 1, usd: 100 }]);
  });
});
