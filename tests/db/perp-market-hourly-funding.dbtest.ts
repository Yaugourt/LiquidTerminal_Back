/**
 * The statement behind the Funding page's averages and sign flips (`readFundingDigest`) on a real Postgres:
 * the hours it counts, the paid rate over the sampled one, the window edges, the first and last rate, what it
 * leaves out, and the same answer as the in-memory aggregation the unit tests use. Also how long it takes over
 * 30 days of 364 markets, the volume it is bounded to.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { FUNDING_DIGEST_MAX_MARKETS } from '../../src/constants/perps.funding';
import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { PerpMarketHourlyRepository } from '../../src/repositories/prisma/perp-market-hourly.repository';
import { aggregateHours, syntheticHours, type HourFigures } from '../fixtures/perps/funding-inputs';
import { disconnect, x } from './helpers';

const HOUR = 3_600_000;
const TO = Date.UTC(2026, 11, 8, 14);
const repo = new PerpMarketHourlyRepository(prismaHistorical, prismaHistorical);

/** Writes hourly rows the way the sampler (sampled) and the paid-rate loops (paid) leave them. */
async function seed(market: string, rows: readonly HourFigures[]): Promise<void> {
  for (const row of rows) {
    await x(
      `INSERT INTO perp_market_hourly (market, hour_start, dex, funding_sampled, funding_paid, sampled_at, source)
       VALUES ($1, $2::timestamptz, '', $3::numeric, $4::numeric, $2::timestamptz, 'snapshot')
       ON CONFLICT (market, hour_start) DO UPDATE SET funding_sampled = EXCLUDED.funding_sampled, funding_paid = EXCLUDED.funding_paid`,
      market,
      new Date(row.hourMs).toISOString(),
      row.sampled === null ? null : row.sampled.toFixed(10),
      row.paid === null ? null : row.paid.toFixed(10)
    );
  }
}

const roundTo10 = (value: number | null): number | null => (value === null ? null : Number(value.toFixed(10)));
const hoursBack = (n: number): number => TO - n * HOUR;

beforeEach(() => x('TRUNCATE perp_market_hourly'));
afterAll(async () => {
  await x('TRUNCATE perp_market_hourly');
  await disconnect();
});

describe('readFundingDigest', () => {
  it('counts the hours that have a rate, prefers the paid one, and gives the sum, the paid hours and the first and last rate', async () => {
    await seed('AAA', [
      { hourMs: hoursBack(3), paid: 0.00002, sampled: 0.00001 },
      { hourMs: hoursBack(2), paid: null, sampled: 0.00004 },
      { hourMs: hoursBack(1), paid: -0.00001, sampled: null },
      { hourMs: hoursBack(0), paid: null, sampled: 0.00003 },
    ]);
    const [digest] = await repo.readFundingDigest(TO);
    expect(digest.market).toBe('AAA');
    expect(digest['24h']).toEqual({ hours: 4, paidHours: 2, sum: expect.closeTo(0.00002 + 0.00004 - 0.00001 + 0.00003, 12), first: 0.00002, last: 0.00003 });
    expect(digest['7d']).toEqual(digest['24h']);
    expect(digest['30d']).toEqual(digest['24h']);
  });

  it('does not count an hour with neither rate, and reads a rate of exactly 0 as a rate', async () => {
    await seed('AAA', [
      { hourMs: hoursBack(2), paid: null, sampled: null },
      { hourMs: hoursBack(1), paid: 0, sampled: 0.00001 },
      { hourMs: hoursBack(0), paid: null, sampled: 0 },
    ]);
    const [digest] = await repo.readFundingDigest(TO);
    expect(digest['24h']).toEqual({ hours: 2, paidHours: 1, sum: 0, first: 0, last: 0 });
  });

  it('includes the first hour of each window and the hour in progress, and nothing before or after', async () => {
    const edge = (n: number): HourFigures => ({ hourMs: hoursBack(n), paid: null, sampled: 0.00001 * (n + 1) });
    await seed('AAA', [edge(-1), edge(0), edge(23), edge(24), edge(167), edge(168), edge(719), edge(720)]);
    const [digest] = await repo.readFundingDigest(TO);
    // 24 h: hours 0..23 back. 7 d: 0..167. 30 d: 0..719. An hour after the one in progress is nobody's.
    expect(digest['24h']).toMatchObject({ hours: 2, last: 0.00001 });
    expect(digest['24h'].first).toBeCloseTo(0.00001 * 24, 12);
    expect(digest['7d']).toMatchObject({ hours: 4 });
    expect(digest['7d'].first).toBeCloseTo(0.00001 * 168, 12);
    expect(digest['30d']).toMatchObject({ hours: 6, last: 0.00001 });
    expect(digest['30d'].first).toBeCloseTo(0.00001 * 720, 12);
  });

  it('leaves out a market that has no rate in the 30 days, and orders the others by name', async () => {
    await seed('ZZZ', [{ hourMs: hoursBack(1), paid: null, sampled: 0.00001 }]);
    await seed('AAA', [{ hourMs: hoursBack(1), paid: 0.00001, sampled: null }]);
    await seed('OLD', [{ hourMs: hoursBack(721), paid: 0.00001, sampled: 0.00001 }]);
    await seed('NIL', [{ hourMs: hoursBack(1), paid: null, sampled: null }]);
    expect((await repo.readFundingDigest(TO)).map((d) => d.market)).toEqual(['AAA', 'ZZZ']);
  });

  it('gives the empty answer for an empty table', async () => {
    expect(await repo.readFundingDigest(TO)).toEqual([]);
  });

  it('answers what the in-memory aggregation answers, on hourly rows with gaps, paid and sampled hours and sign changes', async () => {
    const markets = ['BTC', 'xyz:SOXL', 'ETH', 'xyz:flipper'];
    const all = new Map<string, HourFigures[]>();
    markets.forEach((market, i) => {
      const rows = syntheticHours({ market, rate: 0.00001 * (i + 1) - 0.00002, toHour: TO, days: 30, paidUntil: TO - 5 * HOUR, flipper: market === 'xyz:flipper' });
      // The columns keep 10 decimals: the rows the in-memory side aggregates are the ones the table holds.
      all.set(market, rows.map((row) => ({ ...row, paid: roundTo10(row.paid), sampled: roundTo10(row.sampled) })));
    });
    for (const [market, rows] of all) await seed(market, rows);
    const digests = await repo.readFundingDigest(TO);
    // The order is the database's collation, which is not the one of a JavaScript sort: the set is what is checked.
    expect(digests.map((d) => d.market).sort()).toEqual([...markets].sort());
    for (const digest of digests) {
      const expected = aggregateHours(digest.market, all.get(digest.market)!, TO);
      for (const key of ['24h', '7d', '30d'] as const) {
        expect([digest.market, key, digest[key].hours, digest[key].paidHours, digest[key].first, digest[key].last]).toEqual([
          digest.market,
          key,
          expected[key].hours,
          expected[key].paidHours,
          expected[key].first,
          expected[key].last,
        ]);
        expect(digest[key].sum as number).toBeCloseTo(expected[key].sum as number, 10);
      }
    }
    // The synthetic hours are made so that hours are missing and the window's rates are of both kinds.
    const flipper = digests.find((d) => d.market === 'xyz:flipper')!;
    expect(flipper['24h'].first! * flipper['24h'].last!).toBeLessThan(0);
    expect(flipper['24h'].paidHours).toBeLessThan(flipper['24h'].hours);
    expect(flipper['30d'].hours).toBeLessThan(720);
  });

  it.each(['America/New_York', 'Asia/Kolkata', 'Pacific/Chatham'])('is not moved by the session time zone (%s)', async (zone) => {
    await seed('AAA', [
      { hourMs: hoursBack(23), paid: 0.00001, sampled: null },
      { hourMs: hoursBack(24), paid: 0.00002, sampled: null },
    ]);
    await prismaHistorical.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
      const [digest] = await new PerpMarketHourlyRepository(tx, tx).readFundingDigest(TO);
      expect(digest['24h'].hours).toBe(1);
      expect(digest['7d'].hours).toBe(2);
    });
  });

  it('answers at most the number of markets it is bounded to', async () => {
    await x(
      `INSERT INTO perp_market_hourly (market, hour_start, dex, funding_sampled, sampled_at, source)
       SELECT 'M' || lpad(m::text, 5, '0'), $1::timestamptz, '', 0.00001, $1::timestamptz, 'snapshot' FROM generate_series(1, $2::int) AS m`,
      new Date(TO).toISOString(),
      FUNDING_DIGEST_MAX_MARKETS + 5
    );
    expect(await repo.readFundingDigest(TO)).toHaveLength(FUNDING_DIGEST_MAX_MARKETS);
  });

  it('reads 30 days of 364 markets (262,080 rows) in one statement, and the figures are right', async () => {
    await x(
      `INSERT INTO perp_market_hourly (market, hour_start, dex, funding_sampled, funding_paid, sampled_at, source)
       SELECT 'M' || lpad(m::text, 3, '0'), $1::timestamptz - (h || ' hours')::interval, '',
              0.00001 * m, CASE WHEN h > 10 THEN 0.00002 * m END, $1::timestamptz, 'snapshot'
       FROM generate_series(1, 364) AS m, generate_series(0, 719) AS h`,
      new Date(TO).toISOString()
    );
    const started = Date.now();
    const digests = await repo.readFundingDigest(TO);
    const elapsedMs = Date.now() - started;
    // Printed so that the figure can be quoted: it is a measurement of this machine, not an assertion.
    console.log(`readFundingDigest over 262,080 rows: ${elapsedMs} ms, ${digests.length} markets`);
    expect(digests).toHaveLength(364);
    const m = digests.find((d) => d.market === 'M010')!;
    // Hours 0..10 sampled (11 of them), the rest paid.
    expect(m['24h']).toMatchObject({ hours: 24, paidHours: 13, first: 0.0002, last: 0.0001 });
    expect(m['30d']).toMatchObject({ hours: 720, paidHours: 709 });
    expect(m['30d'].sum as number).toBeCloseTo(11 * 0.0001 + 709 * 0.0002, 9);
    expect(elapsedMs).toBeLessThan(30_000);
  }, 180_000);
});
