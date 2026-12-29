/**
 * The statement behind `GET /hip3/share` on a real Postgres: only the 23:00 rows the sampler wrote, one entry per
 * market with its days in order, the fill's rows left out, and a list too long refused rather than cut.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { HIP3_SHARE_MAX_MARKETS } from '../../src/constants/hip3';
import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { PerpMarketHourlyRepository } from '../../src/repositories/prisma/perp-market-hourly.repository';
import { disconnect, x } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const D0 = Date.UTC(2026, 11, 1);
const repo = new PerpMarketHourlyRepository(prismaHistorical, prismaHistorical);

const row = (market: string, hourMs: number, source: string, volume: number | null, oi: number | null): Promise<number> =>
  x(
    `INSERT INTO perp_market_hourly (market, hour_start, dex, oi_usd, volume24h_usd, sampled_at, source)
     VALUES ($1, $2::timestamptz, $3, $4::numeric, $5::numeric, $2::timestamptz, $6)`,
    market,
    new Date(hourMs).toISOString(),
    market.includes(':') ? market.split(':')[0] : '',
    oi,
    volume,
    source
  );

beforeEach(() => x('TRUNCATE perp_market_hourly'));
afterAll(async () => {
  await x('TRUNCATE perp_market_hourly');
  await disconnect();
});

describe('readDayEnds', () => {
  it('reads the sampled 23:00 rows of each day of the range, per market, oldest first', async () => {
    await row('BTC', D0 + DAY + 23 * HOUR, 'snapshot', 20, null);
    await row('BTC', D0 + 23 * HOUR, 'snapshot', 10, 5);
    await row('BTC', D0 + 22 * HOUR, 'snapshot', 999, 999);
    await row('BTC', D0 + 2 * DAY + 23 * HOUR, 'snapshot', 30, 7);
    await row('xyz:SPX', D0 + 23 * HOUR, 'snapshot', 3, 2);
    await row('xyz:SPX', D0 + DAY + 23 * HOUR, 'hd-backfill', 4, 2);
    await row('xyz:OLD', D0 + 23 * HOUR, 'hl_paid', null, null);
    expect(await repo.readDayEnds(D0, D0 + DAY)).toEqual([
      { market: 'BTC', dex: '', hours: [D0 + 23 * HOUR, D0 + DAY + 23 * HOUR], volumeUsd: [10, 20], oiUsd: [5, null] },
      { market: 'xyz:SPX', dex: 'xyz', hours: [D0 + 23 * HOUR], volumeUsd: [3], oiUsd: [2] },
    ]);
  });

  it('runs under a time limit and refuses more markets than one read returns', async () => {
    await x(
      `INSERT INTO perp_market_hourly (market, hour_start, volume24h_usd, sampled_at, source)
       SELECT 'M' || n, $1::timestamptz, 1, $1::timestamptz, 'snapshot' FROM generate_series(1, $2::int) AS n`,
      new Date(D0 + 23 * HOUR).toISOString(),
      HIP3_SHARE_MAX_MARKETS + 1
    );
    await expect(repo.readDayEnds(D0, D0, { timeoutMs: 8_000 })).rejects.toThrow(RangeError);
  });

  it('takes days only', async () => {
    await expect(repo.readDayEnds(D0 + HOUR, D0 + DAY)).rejects.toThrow(RangeError);
  });
});
