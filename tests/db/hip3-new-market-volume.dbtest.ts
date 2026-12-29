/** `readVolumesAt` on a real Postgres: exact (market, hour) pairs, a row with no volume and a neighbouring hour left out. */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { PerpMarketHourlyRepository } from '../../src/repositories/prisma/perp-market-hourly.repository';
import { disconnect, x } from './helpers';

const repo = new PerpMarketHourlyRepository(prismaHistorical, prismaHistorical);
const hour = (day: number, h = 23) => Date.UTC(2026, 11, day, h);

beforeEach(() => x('TRUNCATE perp_market_hourly'));
afterAll(async () => {
  await x('TRUNCATE perp_market_hourly');
  await disconnect();
});

it('answers the pairs asked that the table holds a volume for, and nothing else', async () => {
  for (const [market, at, volume] of [
    ['xyz:A', hour(10), 1234.56],
    ['xyz:A', hour(11), null],
    ['xyz:B', hour(10), 7],
    ['xyz:B', hour(10, 22), 99],
    ['xyz:B', hour(11), 55],
  ] as const) {
    await x(`INSERT INTO perp_market_hourly (market, hour_start, dex, volume24h_usd, sampled_at, source) VALUES ($1, to_timestamp($2::float8 / 1000), 'xyz', $3::numeric, now(), 'snapshot')`, market, at, volume);
  }
  const found = await repo.readVolumesAt([
    { market: 'xyz:A', hourMs: hour(10) },
    { market: 'xyz:A', hourMs: hour(11) },
    { market: 'xyz:B', hourMs: hour(10) },
    { market: 'xyz:C', hourMs: hour(10) },
  ]);
  expect(Object.fromEntries(found)).toEqual({ [`xyz:A|${hour(10)}`]: 1234.56, [`xyz:B|${hour(10)}`]: 7 });
  expect(await repo.readVolumesAt([])).toEqual(new Map());
});
