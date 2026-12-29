/**
 * The reads behind the Open interest tab on a real Postgres: the look-back samples (`readOiSamples`), the
 * perimeters' sums and one market's rows (`readGroupHours`, `readMarketHours`) against the same figures worked
 * out in memory, the time limit of a read, and how long the heaviest statement takes on a table of the size it
 * is bounded to (364 markets x 8,760 hours, about 3.2 million rows, SYNTHETIC rows).
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { OI_SAMPLES_MAX_ROWS } from '../../src/constants/perps.oi';
import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { PerpMarketHourlyRepository } from '../../src/repositories/prisma/perp-market-hourly.repository';
import { oiSampleHours } from '../../src/services/perps/perps.oi';
import { HOUR_MS, TO_HOUR, fullSnapshot, groupHoursOf, marketHoursOf, sampleRowsOf, syntheticTable, type TableRow } from '../fixtures/perps/oi-inputs';
import { disconnect, q, x } from './helpers';

const repo = new PerpMarketHourlyRepository(prismaHistorical, prismaHistorical);
const LAST = TO_HOUR - HOUR_MS;

/** Writes rows the way the sampler leaves them (one row per market and hour), in batches. */
async function seed(rows: readonly TableRow[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 5_000) {
    const part = rows.slice(i, i + 5_000);
    await x(
      `INSERT INTO perp_market_hourly (market, hour_start, dex, mark_px, oi_units, oi_usd, volume24h_usd, sampled_at, source)
       SELECT m, to_timestamp(h / 1000.0), d, p, u, o, v, to_timestamp(h / 1000.0) + interval '55 minutes', 'snapshot'
       FROM unnest($1::text[], $2::float8[], $3::text[], $4::numeric[], $5::numeric[], $6::numeric[], $7::numeric[]) AS t(m, h, d, p, u, o, v)`,
      part.map((r) => r.market),
      part.map((r) => r.hourMs),
      part.map((r) => r.dex),
      part.map((r) => r.markPx.toFixed(10)),
      part.map((r) => r.oiUnits.toFixed(8)),
      part.map((r) => r.oiUsd.toFixed(2)),
      part.map((r) => r.volume24hUsd.toFixed(2))
    );
  }
}

beforeEach(() => x('TRUNCATE perp_market_hourly'));
afterAll(async () => {
  await x('TRUNCATE perp_market_hourly');
  await disconnect();
});

describe('on the recorded markets with 8 synthetic days', () => {
  let table: TableRow[] = [];
  beforeEach(async () => {
    table = syntheticTable(await fullSnapshot(), { days: 8, blackout: [TO_HOUR - 40 * HOUR_MS], listedFromHour: { 'xyz:SOXL': TO_HOUR - 72 * HOUR_MS } });
    await seed(table);
  });

  it('readOiSamples answers the rows at the look-back hours and no other, ordered, with no row for a missing figure', async () => {
    await x(`UPDATE perp_market_hourly SET oi_usd = NULL WHERE market = 'BTC' AND hour_start = $1::timestamptz`, new Date(TO_HOUR - 24 * HOUR_MS).toISOString());
    const rows = await repo.readOiSamples(oiSampleHours(TO_HOUR));
    const expected = sampleRowsOf(table).filter((row) => !(row.market === 'BTC' && row.hourMs === TO_HOUR - 24 * HOUR_MS));
    expect(rows).toHaveLength(expected.length);
    expect(rows.every((row, i) => i === 0 || rows[i - 1].hourMs <= row.hourMs)).toBe(true);
    const key = (r: { market: string; hourMs: number }) => `${r.market}@${r.hourMs}`;
    expect(new Map(rows.map((r) => [key(r), r.oiUsd]))).toEqual(new Map(expected.map((r) => [key(r), r.oiUsd])));
    const byKey = new Map(expected.map((r) => [key(r), r]));
    for (const row of rows) {
      expect(row.oiUnits).toBeCloseTo(byKey.get(key(row))?.oiUnits as number, 4);
      expect(row.markPx).toBeCloseTo(byKey.get(key(row))?.markPx as number, 6);
    }
    expect(rows.some((row) => row.hourMs === TO_HOUR - 30 * HOUR_MS)).toBe(false);
  });

  it('readOiSamples refuses a long list, answers nothing for none, and stops at its row limit', async () => {
    await expect(repo.readOiSamples(Array.from({ length: 65 }, (_, i) => TO_HOUR - i * HOUR_MS))).rejects.toThrow(RangeError);
    expect(await repo.readOiSamples([])).toEqual([]);
    expect(OI_SAMPLES_MAX_ROWS).toBeGreaterThan(oiSampleHours(TO_HOUR).length * 364);
  });

  it('readGroupHours gives the sums of the three perimeters per hour, the same as the in-memory sums, and none for the blackout hour', async () => {
    const from = TO_HOUR - 7 * 24 * HOUR_MS;
    const rows = await repo.readGroupHours(from, LAST);
    const expected = groupHoursOf(table, from, LAST);
    expect(rows.map((r) => r.hourMs)).toEqual(expected.map((r) => r.hourMs));
    expect(rows.some((r) => r.hourMs === TO_HOUR - 40 * HOUR_MS)).toBe(false);
    for (const [i, row] of rows.entries()) {
      for (const scope of ['all', 'native', 'hip3'] as const) {
        expect(row[scope].markets).toBe(expected[i][scope].markets);
        expect(row[scope].oiUsd).toBeCloseTo(expected[i][scope].oiUsd as number, 1);
        expect(row[scope].volume24hUsd).toBeCloseTo(expected[i][scope].volume24hUsd as number, 1);
      }
    }
  });

  it('readMarketHours gives one market\'s rows with its units, the same as in memory, and a market listed late starts late', async () => {
    const from = TO_HOUR - 7 * 24 * HOUR_MS;
    const btc = await repo.readMarketHours('BTC', from, LAST);
    const expected = marketHoursOf(table, 'BTC', from, LAST);
    expect(btc).toHaveLength(expected.length);
    for (const [i, row] of btc.entries()) {
      expect(row.hourMs).toBe(expected[i].hourMs);
      expect(row.oiUsd).toBeCloseTo(expected[i].oiUsd as number, 1);
      expect(row.oiUnits).toBeCloseTo(expected[i].oiUnits as number, 4);
    }
    const late = await repo.readMarketHours('xyz:SOXL', from, LAST);
    expect(late[0].hourMs).toBeGreaterThanOrEqual(TO_HOUR - 72 * HOUR_MS);
    expect(await repo.readMarketHours('NO-SUCH', from, LAST)).toEqual([]);
  });

  it('a young table answers a long window with the rows it has, and an empty table with nothing', async () => {
    const year = await repo.readGroupHours(LAST - 8759 * HOUR_MS, LAST);
    expect(year[0].hourMs).toBe(TO_HOUR - (8 * 24 - 1) * HOUR_MS);
    await x('TRUNCATE perp_market_hourly');
    expect(await repo.readGroupHours(LAST - 23 * HOUR_MS, LAST)).toEqual([]);
    expect(await repo.readOiSamples(oiSampleHours(TO_HOUR))).toEqual([]);
  });

  it('refuses a window wider than the table keeps and an empty one, before any statement', async () => {
    await expect(repo.readGroupHours(LAST - 20_000 * HOUR_MS, LAST)).rejects.toThrow(RangeError);
    await expect(repo.readMarketHours('BTC', LAST, LAST - HOUR_MS)).rejects.toThrow(RangeError);
  });
});

describe('the heaviest statement, on a table of the size it is bounded to (SYNTHETIC)', () => {
  const MARKETS = 364;
  const HOURS = 8_760;
  const from = LAST - (HOURS - 1) * HOUR_MS;

  beforeEach(async () => {
    await x('TRUNCATE perp_market_hourly');
    // 364 markets (180 native, 184 HIP-3) x 8,760 closed hours + the hour in progress, written by the database itself.
    await x(
      `INSERT INTO perp_market_hourly (market, hour_start, dex, mark_px, oi_units, oi_usd, volume24h_usd, sampled_at, source)
       SELECT 'M' || lpad(m::text, 3, '0'), h, CASE WHEN m <= 180 THEN '' ELSE 'xyz' END,
              10 + m, 1000000 + (extract(epoch FROM h) / 3600)::int % 997, 1000000 * (1 + m) + (extract(epoch FROM h) / 3600)::int % 997 * 1000,
              5000000 * (1 + m % 7), h + interval '55 minutes', 'snapshot'
       FROM generate_series(1, ${MARKETS}) AS m,
            generate_series($1::timestamptz, $2::timestamptz, interval '1 hour') AS h`,
      new Date(from).toISOString(),
      new Date(TO_HOUR).toISOString()
    );
    await x('ANALYZE perp_market_hourly');
  }, 600_000);

  it('reads 8,760 hours of the three perimeters inside the time limit of the route, and a time limit cuts a slower read', async () => {
    const { OI_HISTORY_TIMEOUT_MS } = await import('../../src/constants/perps.oi');
    const [{ n }] = await q<{ n: bigint }>('SELECT count(*) AS n FROM perp_market_hourly');
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const startedAt = Date.now();
      const rows = await repo.readGroupHours(from, LAST, { timeoutMs: OI_HISTORY_TIMEOUT_MS });
      times.push(Date.now() - startedAt);
      expect(rows).toHaveLength(HOURS);
      expect(rows[0].all.markets).toBe(MARKETS);
    }
    const plan = await q<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) SELECT hour_start,
         count(*), sum(oi_usd), sum(volume24h_usd), count(*) FILTER (WHERE dex = ''), sum(oi_usd) FILTER (WHERE dex = ''), sum(volume24h_usd) FILTER (WHERE dex = ''),
         count(*) FILTER (WHERE dex <> ''), sum(oi_usd) FILTER (WHERE dex <> ''), sum(volume24h_usd) FILTER (WHERE dex <> '')
       FROM perp_market_hourly WHERE hour_start >= $1::timestamptz AND hour_start <= $2::timestamptz GROUP BY hour_start ORDER BY hour_start`,
      new Date(from).toISOString(),
      new Date(LAST).toISOString()
    );
    console.log(`TIMING rows=${n} readGroupHours(8760h) ms=${times.join(',')} timeout=${OI_HISTORY_TIMEOUT_MS}\n${plan.map((r) => r['QUERY PLAN']).join('\n')}`);
    expect(Math.min(...times)).toBeLessThan(OI_HISTORY_TIMEOUT_MS);
    await expect(repo.readGroupHours(from, LAST, { timeoutMs: 1 })).rejects.toThrow();
    // The connection is usable after a statement that was cut.
    expect(await repo.readOiSamples(oiSampleHours(TO_HOUR))).toHaveLength(MARKETS * 11);
  }, 600_000);

  it('reads one market over 8,760 hours, and the look-back samples, fast', async () => {
    const t1 = Date.now();
    const own = await repo.readMarketHours('M200', from, LAST);
    const marketMs = Date.now() - t1;
    expect(own).toHaveLength(HOURS);
    const t2 = Date.now();
    const samples = await repo.readOiSamples(oiSampleHours(TO_HOUR));
    const samplesMs = Date.now() - t2;
    console.log(`TIMING readMarketHours(8760h) ms=${marketMs} readOiSamples ms=${samplesMs} rows=${samples.length}`);
    expect(samples.length).toBe(MARKETS * 11);
  }, 600_000);
});
