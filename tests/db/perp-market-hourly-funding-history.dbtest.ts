/**
 * The statements behind the Funding history (heat grid, series) and the paid-rate loops on a real Postgres:
 * `upsertPaidHours` (a row the sampler wrote keeps every column but the paid rate, a missing row is created with
 * the funding columns only, the last entry of a batch wins), `readLastPaidHours`, `readFundingGrid` (paid before
 * sampled, null hours left out, the order, the markets asked for), the same answers as the in-memory ones the
 * unit tests use, and how long the heat statement takes on a full table (SYNTHETIC rows).
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { FUNDING_GRID_MAX_MARKETS } from '../../src/constants/perps.funding';
import { FUNDING_HEAT_MARKETS, FUNDING_HEAT_TIMEOUT_MS } from '../../src/constants/perps.funding-history';
import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { PerpMarketHourlyRepository, type PaidHourRow } from '../../src/repositories/prisma/perp-market-hourly.repository';
import { aggregateHours, syntheticHours, type HourFigures } from '../fixtures/perps/funding-inputs';
import { disconnect, q, x } from './helpers';

const HOUR = 3_600_000;
const TO = Date.UTC(2026, 11, 8, 14);
const LAST = TO - HOUR;
const repo = new PerpMarketHourlyRepository(prismaHistorical, prismaHistorical);

const paid = (market: string, hourMs: number, rate: number, over: Partial<PaidHourRow> = {}): PaidHourRow => ({
  market,
  dex: market.includes(':') ? market.slice(0, market.indexOf(':')) : '',
  hourMs,
  rate,
  paidAtMs: hourMs + HOUR + 39,
  source: 'hd_paid',
  ...over,
});

interface RowOf {
  market: string;
  hourMs: number;
  dex: string;
  markPx: number | null;
  oiUsd: number | null;
  volume: number | null;
  sampled: number | null;
  paid: number | null;
  sampledAt: number;
  source: string;
}

const rowsOf = (market?: string): Promise<RowOf[]> =>
  q<RowOf>(
    `SELECT market, (extract(epoch FROM hour_start) * 1000)::float8 AS "hourMs", dex, mark_px::float8 AS "markPx", oi_usd::float8 AS "oiUsd",
            volume24h_usd::float8 AS volume, funding_sampled::float8 AS sampled, funding_paid::float8 AS paid,
            (extract(epoch FROM sampled_at) * 1000)::float8 AS "sampledAt", source
     FROM perp_market_hourly ${market ? `WHERE market = '${market}'` : ''} ORDER BY market, hour_start`
  );

/** A row as the sampler leaves it at H:55. */
async function sample(market: string, hourMs: number, sampled: number | null, oiUsd = 5_000_000, at = hourMs + 55 * 60_000): Promise<void> {
  await x(
    `INSERT INTO perp_market_hourly (market, hour_start, dex, mark_px, oi_units, oi_usd, volume24h_usd, funding_sampled, sampled_at, source)
     VALUES ($1, $2::timestamptz, '', 100, 50000, $3::numeric, 7000000, $4::numeric, $5::timestamptz, 'snapshot')
     ON CONFLICT (market, hour_start) DO NOTHING`,
    market,
    new Date(hourMs).toISOString(),
    oiUsd.toFixed(2),
    sampled === null ? null : sampled.toFixed(10),
    new Date(at).toISOString()
  );
}

beforeEach(() => x('TRUNCATE perp_market_hourly'));
afterAll(async () => {
  await x('TRUNCATE perp_market_hourly');
  await disconnect();
});

describe('upsertPaidHours', () => {
  it('creates a row for an hour the sampler has no row for, with the funding columns only', async () => {
    expect(await repo.upsertPaidHours([paid('xyz:AAA', LAST - 3 * HOUR, 0.0000125, { source: 'hl_paid' })])).toBe(1);
    expect(await rowsOf()).toEqual([
      { market: 'xyz:AAA', hourMs: LAST - 3 * HOUR, dex: 'xyz', markPx: null, oiUsd: null, volume: null, sampled: null, paid: 0.0000125, sampledAt: LAST - 2 * HOUR + 39, source: 'hl_paid' },
    ]);
  });

  it('only sets the paid rate on a row the sampler wrote: its sampled rate, open interest, price, time and source stay', async () => {
    await sample('BTC', LAST - HOUR, 0.00001);
    const before = (await rowsOf('BTC'))[0];
    await repo.upsertPaidHours([paid('BTC', LAST - HOUR, 0.000012)]);
    const after = (await rowsOf('BTC'))[0];
    expect(after).toEqual({ ...before, paid: 0.000012 });
    expect(after.source).toBe('snapshot');
    expect(after.sampled).toBe(0.00001);
    expect(after.oiUsd).toBe(5_000_000);
  });

  it('keeps the paid rate when the sampler writes the same hour again, and fills what a paid-only row lacks', async () => {
    await repo.upsertPaidHours([paid('BTC', LAST - HOUR, 0.000012)]);
    // A sample stamped after the paid one (a late retry of the hour) writes its columns; the paid rate stays.
    await x(
      `INSERT INTO perp_market_hourly (market, hour_start, dex, oi_usd, funding_sampled, sampled_at, source)
       VALUES ('BTC', $1::timestamptz, '', 9, 0.00001, $2::timestamptz, 'snapshot')
       ON CONFLICT (market, hour_start) DO UPDATE SET oi_usd = EXCLUDED.oi_usd, funding_sampled = EXCLUDED.funding_sampled, sampled_at = EXCLUDED.sampled_at, source = EXCLUDED.source`,
      new Date(LAST - HOUR).toISOString(),
      new Date(LAST + 10 * 60_000).toISOString()
    );
    expect((await rowsOf('BTC'))[0]).toMatchObject({ paid: 0.000012, sampled: 0.00001, oiUsd: 9 });
  });

  it('overwrites a paid rate with the one it is given, stores 0 and negative rates, and keeps 10 decimals', async () => {
    await repo.upsertPaidHours([paid('BTC', LAST - 3 * HOUR, 0.1), paid('BTC', LAST - 2 * HOUR, 0), paid('BTC', LAST - HOUR, -0.0000028169)]);
    await repo.upsertPaidHours([paid('BTC', LAST - 3 * HOUR, 0.00000625)]);
    const rows = await rowsOf('BTC');
    expect(rows.map((r) => r.paid)).toEqual([0.00000625, 0, -0.0000028169]);
  });

  it('answers the same on a second run (idempotent), and leaves other markets and hours alone', async () => {
    await sample('ETH', LAST - HOUR, 0.00002);
    const batch = [paid('BTC', LAST - 2 * HOUR, 0.00001), paid('BTC', LAST - HOUR, 0.00002)];
    await repo.upsertPaidHours(batch);
    const first = await rowsOf();
    await repo.upsertPaidHours(batch);
    expect(await rowsOf()).toEqual(first);
    expect(first.find((r) => r.market === 'ETH')?.paid).toBeNull();
  });

  it('takes the last entry of a batch that names a row twice, drops a rate that is not a number, and writes nothing for an empty batch', async () => {
    expect(await repo.upsertPaidHours([])).toBe(0);
    const count = await repo.upsertPaidHours([paid('BTC', LAST, 0.1), paid('BTC', LAST, 0.2), paid('BTC', LAST - HOUR, Number.NaN), paid('ETH', LAST, Infinity)]);
    expect(count).toBe(1);
    expect((await rowsOf()).map((r) => [r.market, r.paid])).toEqual([['BTC', 0.2]]);
  });

  it('writes a whole batch of many markets and hours in one statement', async () => {
    const batch: PaidHourRow[] = [];
    for (let m = 0; m < 185; m++) for (let h = 0; h < 8; h++) batch.push(paid(`xyz:M${m}`, LAST - h * HOUR, 0.00001 * (h + 1)));
    expect(await repo.upsertPaidHours(batch)).toBe(185 * 8);
    const [{ n }] = await q<{ n: bigint }>('SELECT count(*) AS n FROM perp_market_hourly');
    expect(Number(n)).toBe(185 * 8);
  });
});

describe('readLastPaidHours', () => {
  it('gives the newest paid hour of each market at or after the start, and leaves out a market with no paid rate there', async () => {
    await repo.upsertPaidHours([paid('BTC', LAST - 5 * HOUR, 0.1), paid('BTC', LAST - 2 * HOUR, 0.1), paid('ETH', LAST - 60 * HOUR, 0.1), paid('xyz:A', LAST, 0.1)]);
    await sample('SOL', LAST - HOUR, 0.00001);
    const last = await repo.readLastPaidHours(LAST - 47 * HOUR);
    expect(last).toEqual(new Map([['BTC', LAST - 2 * HOUR], ['xyz:A', LAST]]));
    expect((await repo.readLastPaidHours(LAST - 100 * HOUR)).get('ETH')).toBe(LAST - 60 * HOUR);
  });

  it('answers an empty map for an empty table', async () => {
    expect(await repo.readLastPaidHours(LAST - 47 * HOUR)).toEqual(new Map());
  });
});

describe('readFundingGrid', () => {
  it('gives the paid rate when stored, else the sampled one, with which it is, and leaves out an hour with neither', async () => {
    await sample('BTC', LAST - 3 * HOUR, 0.00001);
    await sample('BTC', LAST - 2 * HOUR, 0.00002);
    await sample('BTC', LAST - HOUR, null);
    await repo.upsertPaidHours([paid('BTC', LAST - 2 * HOUR, 0.00003), paid('BTC', LAST, 0)]);
    const rows = await repo.readFundingGrid(['BTC'], LAST - 3 * HOUR, LAST);
    expect(rows).toEqual([
      { market: 'BTC', hourMs: LAST - 3 * HOUR, rate: 0.00001, paid: false },
      { market: 'BTC', hourMs: LAST - 2 * HOUR, rate: 0.00003, paid: true },
      { market: 'BTC', hourMs: LAST, rate: 0, paid: true },
    ]);
  });

  it('is ordered by market then hour, takes only the markets and hours it is given, both ends included', async () => {
    for (const market of ['ZZZ', 'AAA', 'MID', 'OUT']) for (const h of [3, 1, 2, 0]) await sample(market, LAST - h * HOUR, 0.00001 * (h + 1));
    const rows = await repo.readFundingGrid(['ZZZ', 'AAA', 'MID'], LAST - 2 * HOUR, LAST - HOUR);
    expect(rows.map((r) => `${r.market}@${(r.hourMs - LAST) / HOUR}`)).toEqual(['AAA@-2', 'AAA@-1', 'MID@-2', 'MID@-1', 'ZZZ@-2', 'ZZZ@-1']);
    expect(rows.every((r) => r.market !== 'OUT')).toBe(true);
  });

  it('returns a market listed in the middle of the window from its first hour, and nothing for an empty table or no market', async () => {
    await sample('NEW', LAST - 2 * HOUR, 0.00001);
    await sample('NEW', LAST - HOUR, 0.00001);
    expect((await repo.readFundingGrid(['NEW', 'NONE'], LAST - 10 * HOUR, LAST)).map((r) => r.hourMs)).toEqual([LAST - 2 * HOUR, LAST - HOUR]);
    expect(await repo.readFundingGrid([], LAST - HOUR, LAST)).toEqual([]);
    await x('TRUNCATE perp_market_hourly');
    expect(await repo.readFundingGrid(['NEW'], LAST - HOUR, LAST)).toEqual([]);
  });

  it('refuses a list of markets that is not the grid\'s, and a window that is empty or too wide, before any statement', async () => {
    await expect(repo.readFundingGrid(Array.from({ length: FUNDING_GRID_MAX_MARKETS + 1 }, (_, i) => `M${i}`), LAST - HOUR, LAST)).rejects.toThrow(RangeError);
    await expect(repo.readFundingGrid(['BTC'], LAST, LAST - HOUR)).rejects.toThrow(RangeError);
    await expect(repo.readFundingGrid(['BTC'], LAST - 20_000 * HOUR, LAST)).rejects.toThrow(RangeError);
  });

  it('answers what the in-memory grid answers, on rows with gaps, paid and sampled hours', async () => {
    const markets = ['BTC', 'xyz:SOXL', 'ETH'];
    const all = new Map<string, HourFigures[]>();
    markets.forEach((market, i) => {
      const rows = syntheticHours({ market, rate: 0.00001 * (i + 1), toHour: LAST, days: 14, paidUntil: LAST - 5 * HOUR });
      all.set(market, rows.map((row) => ({ ...row, paid: row.paid === null ? null : Number(row.paid.toFixed(10)), sampled: row.sampled === null ? null : Number(row.sampled.toFixed(10)) })));
    });
    for (const [market, rows] of all) {
      for (const row of rows) {
        await x(
          `INSERT INTO perp_market_hourly (market, hour_start, dex, funding_sampled, funding_paid, sampled_at, source) VALUES ($1, $2::timestamptz, '', $3::numeric, $4::numeric, $2::timestamptz, 'snapshot')`,
          market,
          new Date(row.hourMs).toISOString(),
          row.sampled === null ? null : row.sampled.toFixed(10),
          row.paid === null ? null : row.paid.toFixed(10)
        );
      }
    }
    const from = LAST - 335 * HOUR;
    const rows = await repo.readFundingGrid(markets, from, LAST);
    const expected = markets
      .slice()
      .sort()
      .flatMap((market) =>
        all
          .get(market)!
          .filter((h) => h.hourMs >= from)
          .sort((a, b) => a.hourMs - b.hourMs)
          .map((h) => ({ market, hourMs: h.hourMs, rate: (h.paid ?? h.sampled) as number, paid: h.paid !== null }))
      );
    // The database's order of market names is its collation, not JavaScript's: compare per market.
    for (const market of markets) {
      expect(rows.filter((r) => r.market === market)).toEqual(expected.filter((r) => r.market === market));
    }
    expect(rows).toHaveLength(expected.length);
    expect(rows.every((r, i) => i === 0 || rows[i - 1].market < r.market || (rows[i - 1].market === r.market && rows[i - 1].hourMs < r.hourMs) || rows[i - 1].market.localeCompare(r.market) !== 0)).toBe(true);
    // And the digest the first half reads sees the paid rows the loops wrote.
    const digest = (await repo.readFundingDigest(TO)).find((d) => d.market === 'BTC')!;
    expect(digest['24h'].paidHours).toBe(aggregateHours('BTC', all.get('BTC')!, TO)['24h'].paidHours);
  });
});

describe('the heat statement on a full table (SYNTHETIC)', () => {
  const MARKETS = 364;
  const DAYS = 100;
  const from = LAST - 335 * HOUR;

  beforeEach(async () => {
    await x('TRUNCATE perp_market_hourly');
    // 364 markets x 100 days of hours with a sampled and a paid rate, written by the database itself.
    await x(
      `INSERT INTO perp_market_hourly (market, hour_start, dex, mark_px, oi_units, oi_usd, volume24h_usd, funding_sampled, funding_paid, sampled_at, source)
       SELECT 'M' || lpad(m::text, 3, '0'), h, CASE WHEN m <= 180 THEN '' ELSE 'xyz' END, 10 + m, 1000000, 1000000 * (1 + m), 5000000,
              0.00001 * ((extract(epoch FROM h) / 3600)::int % 7 - 3), CASE WHEN (extract(epoch FROM h) / 3600)::int % 5 = 0 THEN NULL ELSE 0.00001 END,
              h + interval '55 minutes', 'snapshot'
       FROM generate_series(1, ${MARKETS}) AS m, generate_series($1::timestamptz, $2::timestamptz, interval '1 hour') AS h`,
      new Date(LAST - (DAYS * 24 - 1) * HOUR).toISOString(),
      new Date(LAST).toISOString()
    );
    await x('ANALYZE perp_market_hourly');
  }, 600_000);

  it('reads 60 markets over 14 days inside the time limit of the view, and one market over 90 days fast', async () => {
    const ids = Array.from({ length: FUNDING_HEAT_MARKETS }, (_, i) => `M${String(i * 6 + 1).padStart(3, '0')}`);
    const [{ n }] = await q<{ n: bigint }>('SELECT count(*) AS n FROM perp_market_hourly');
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const startedAt = Date.now();
      const rows = await repo.readFundingGrid(ids, from, LAST, { timeoutMs: FUNDING_HEAT_TIMEOUT_MS });
      times.push(Date.now() - startedAt);
      expect(rows).toHaveLength(FUNDING_HEAT_MARKETS * 336);
    }
    const plan = await q<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) SELECT market, hour_start, coalesce(funding_paid, funding_sampled)::float8, (funding_paid IS NOT NULL)
       FROM perp_market_hourly WHERE market = ANY($1::text[]) AND hour_start >= $2::timestamptz AND hour_start <= $3::timestamptz
         AND (funding_paid IS NOT NULL OR funding_sampled IS NOT NULL) ORDER BY market, hour_start LIMIT ${FUNDING_HEAT_MARKETS * 336}`,
      ids,
      new Date(from).toISOString(),
      new Date(LAST).toISOString()
    );
    const t = Date.now();
    const series = await repo.readMarketHours('M200', LAST - 2159 * HOUR, LAST);
    const seriesMs = Date.now() - t;
    console.log(`TIMING rows=${n} readFundingGrid(60 markets x 336h) ms=${times.join(',')} timeout=${FUNDING_HEAT_TIMEOUT_MS} readMarketHours(2160h) ms=${seriesMs}\n${plan.map((r) => r['QUERY PLAN']).join('\n')}`);
    expect(series).toHaveLength(2160);
    // A time limit cuts a slower read, and the connection is usable after it.
    await expect(repo.readFundingGrid(ids, from, LAST, { timeoutMs: 1 })).rejects.toThrow();
    expect(await repo.readFundingGrid(ids.slice(0, 2), LAST - HOUR, LAST)).toHaveLength(4);
    expect(Math.min(...times)).toBeLessThan(FUNDING_HEAT_TIMEOUT_MS);
  }, 600_000);
});
