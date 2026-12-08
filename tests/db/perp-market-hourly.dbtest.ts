/**
 * The statements of the hourly table of the Perpetuals markets on a real Postgres: that the
 * migration made the table, that a sample inserts and a later sample of the same hour overwrites
 * (an older one does not, a null stays null, the funding another loop wrote is left alone), the
 * reads of one market and of the group sums per hour with their market counts, the retention
 * deletion, that a session time zone (a half hour one included) never moves an hour, and how big
 * the table is for a week of every market.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { PerpMarketHourlyRepository } from '../../src/repositories/prisma/perp-market-hourly.repository';
import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { missingHourRanges, type MarketHourBatch, type MarketHourSample } from '../../src/services/perps/perps.market-hourly';
import { disconnect, q, x } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const H0 = Date.UTC(2026, 11, 1, 0);
const repo = new PerpMarketHourlyRepository(prismaHistorical, prismaHistorical);

const sample = (market: string, over: Partial<MarketHourSample> = {}): MarketHourSample => ({
  market,
  dex: market.includes(':') ? market.split(':')[0] : '',
  markPx: 100,
  oiUnits: 10,
  oiUsd: 1_000,
  volume24hUsd: 50_000,
  fundingSampled: 0.0000125,
  ...over,
});
const batch = (hour: number, minutes: number, rows: MarketHourSample[]): MarketHourBatch => ({ hourStart: hour, sampledAt: hour + minutes * 60_000, rows });

interface Stored {
  market: string;
  hour: number;
  dex: string;
  mark_px: string | null;
  oi_units: string | null;
  oi_usd: string | null;
  volume24h_usd: string | null;
  funding_sampled: string | null;
  funding_paid: string | null;
  sampled_at: number;
  source: string;
}
const stored = (): Promise<Stored[]> =>
  q<Stored>(
    `SELECT market, (extract(epoch FROM hour_start) * 1000)::float8 AS hour, dex, mark_px::text, oi_units::text, oi_usd::text,
            volume24h_usd::text, funding_sampled::text, funding_paid::text,
            (extract(epoch FROM sampled_at) * 1000)::float8 AS sampled_at, source
     FROM perp_market_hourly ORDER BY market, hour_start`
  );

beforeEach(() => x('TRUNCATE perp_market_hourly'));
afterAll(async () => {
  await x('TRUNCATE perp_market_hourly');
  await disconnect();
});

describe('the migration', () => {
  it('made the table, with a primary key on (market, hour) and an index on the hour', async () => {
    const columns = await q<{ column_name: string; data_type: string; is_nullable: string; numeric_precision: number | null; numeric_scale: number | null }>(
      `SELECT column_name, data_type, is_nullable, numeric_precision, numeric_scale
       FROM information_schema.columns WHERE table_name = 'perp_market_hourly' ORDER BY ordinal_position`
    );
    expect(columns.map((c) => [c.column_name, c.data_type, c.is_nullable, c.numeric_precision, c.numeric_scale])).toEqual([
      ['market', 'character varying', 'NO', null, null],
      ['hour_start', 'timestamp with time zone', 'NO', null, null],
      ['dex', 'character varying', 'NO', null, null],
      ['mark_px', 'numeric', 'YES', 30, 10],
      ['oi_units', 'numeric', 'YES', 30, 8],
      ['oi_usd', 'numeric', 'YES', 30, 2],
      ['volume24h_usd', 'numeric', 'YES', 30, 2],
      ['funding_sampled', 'numeric', 'YES', 20, 10],
      ['funding_paid', 'numeric', 'YES', 20, 10],
      ['sampled_at', 'timestamp with time zone', 'NO', null, null],
      ['source', 'character varying', 'NO', null, null],
    ]);
    const indexes = await q<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE tablename = 'perp_market_hourly' ORDER BY indexname`);
    expect(indexes.map((i) => i.indexdef.replace(/^.* USING /, ''))).toEqual(['btree (hour_start)', 'btree (market, hour_start)']);
  });
});

describe('upsertHour', () => {
  it('inserts one row per market in one statement and returns the count', async () => {
    const written = await repo.upsertHour(batch(H0, 5, [sample('BTC'), sample('xyz:SOXL', { markPx: 12.3456 }), sample('ETH')]));
    expect(written).toBe(3);
    const rows = await stored();
    expect(rows.map((r) => [r.market, r.dex, r.hour, r.sampled_at, r.source])).toEqual([
      ['BTC', '', H0, H0 + 5 * 60_000, 'snapshot'],
      ['ETH', '', H0, H0 + 5 * 60_000, 'snapshot'],
      ['xyz:SOXL', 'xyz', H0, H0 + 5 * 60_000, 'snapshot'],
    ]);
    expect(rows[2]).toMatchObject({ mark_px: '12.3456000000', oi_units: '10.00000000', oi_usd: '1000.00', volume24h_usd: '50000.00', funding_sampled: '0.0000125000', funding_paid: null });
  });

  it('writes nothing, and runs no statement, for an empty batch', async () => {
    expect(await repo.upsertHour(batch(H0, 5, []))).toBe(0);
    expect(await stored()).toEqual([]);
  });

  it('overwrites the row of the same hour with the later sample, whole', async () => {
    await repo.upsertHour(batch(H0, 5, [sample('BTC'), sample('ETH')]));
    await repo.upsertHour(batch(H0, 55, [sample('BTC', { markPx: 101.5, oiUsd: 2_000, volume24hUsd: 60_000 })]));
    const rows = await stored();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ market: 'BTC', mark_px: '101.5000000000', oi_usd: '2000.00', volume24h_usd: '60000.00', sampled_at: H0 + 55 * 60_000 });
    // A market the later sample does not have keeps the last good sample of the hour it had.
    expect(rows[1]).toMatchObject({ market: 'ETH', sampled_at: H0 + 5 * 60_000 });
  });

  it('keeps an older sample from overwriting a newer one, and lets the same moment write again', async () => {
    await repo.upsertHour(batch(H0, 55, [sample('BTC', { oiUsd: 2_000 })]));
    await repo.upsertHour(batch(H0, 20, [sample('BTC', { oiUsd: 999 })]));
    expect((await stored())[0]).toMatchObject({ oi_usd: '2000.00', sampled_at: H0 + 55 * 60_000 });
    await repo.upsertHour(batch(H0, 55, [sample('BTC', { oiUsd: 2_500 })]));
    expect((await stored())[0].oi_usd).toBe('2500.00');
  });

  it('writes a null as NULL, never 0, and a true zero as 0, including over an earlier figure', async () => {
    await repo.upsertHour(batch(H0, 5, [sample('BTC'), sample('ETH')]));
    await repo.upsertHour(batch(H0, 10, [sample('BTC', { oiUsd: null, oiUnits: null, markPx: null, fundingSampled: null }), sample('ETH', { volume24hUsd: 0, fundingSampled: 0 })]));
    const [btc, eth] = await stored();
    expect(btc).toMatchObject({ mark_px: null, oi_units: null, oi_usd: null, funding_sampled: null, volume24h_usd: '50000.00' });
    expect(eth).toMatchObject({ volume24h_usd: '0.00', funding_sampled: '0.0000000000' });
  });

  it('writes a small rate and a long price exactly as the columns round them (no exponent form reaches the database)', async () => {
    await repo.upsertHour(batch(H0, 5, [sample('A', { fundingSampled: -0.00000012345678, markPx: 0.000123456789012, oiUnits: 1234567.12345678 })]));
    expect((await stored())[0]).toMatchObject({ funding_sampled: '-0.0000001235', mark_px: '0.0001234568', oi_units: '1234567.12345678' });
  });

  it('leaves the funding another loop wrote alone, and moves another hour to a row of its own', async () => {
    await repo.upsertHour(batch(H0, 5, [sample('BTC')]));
    await x(`UPDATE perp_market_hourly SET funding_paid = 0.0000100000 WHERE market = 'BTC'`);
    await repo.upsertHour(batch(H0, 55, [sample('BTC', { oiUsd: 3_000 })]));
    await repo.upsertHour(batch(H0 + HOUR, 5, [sample('BTC', { oiUsd: 4_000 })]));
    const rows = await stored();
    expect(rows.map((r) => [r.hour, r.oi_usd, r.funding_paid])).toEqual([
      [H0, '3000.00', '0.0000100000'],
      [H0 + HOUR, '4000.00', null],
    ]);
  });
});

describe('readMarketHours', () => {
  it('returns the hours of the window of one market, oldest first, the ends included, and none for a missing hour', async () => {
    for (const hour of [0, 1, 3, 4, 7]) await repo.upsertHour(batch(H0 + hour * HOUR, 55, [sample('BTC', { oiUsd: 1_000 + hour }), sample('ETH')]));
    const rows = await repo.readMarketHours('BTC', H0 + HOUR, H0 + 4 * HOUR);
    expect(rows.map((r) => [r.hourMs, r.oiUsd])).toEqual([
      [H0 + HOUR, 1_001],
      [H0 + 3 * HOUR, 1_003],
      [H0 + 4 * HOUR, 1_004],
    ]);
    expect(rows[0]).toMatchObject({ markPx: 100, oiUnits: 10, volume24hUsd: 50_000, fundingSampled: 0.0000125, fundingPaid: null, sampledAt: H0 + HOUR + 55 * 60_000, source: 'snapshot' });
    // The gap bookkeeping names what the read left out.
    expect(missingHourRanges(rows.map((r) => r.hourMs), H0 + HOUR, H0 + 4 * HOUR)).toEqual([{ fromMs: H0 + 2 * HOUR, toMs: H0 + 2 * HOUR }]);
    expect(await repo.readMarketHours('NOPE', H0, H0 + DAY)).toEqual([]);
  });

  it('refuses a window that is empty or wider than the table keeps', async () => {
    await expect(repo.readMarketHours('BTC', H0 + HOUR, H0)).rejects.toThrow(RangeError);
    await expect(repo.readMarketHours('BTC', H0, H0 + 402 * DAY)).rejects.toThrow(RangeError);
    await expect(repo.readGroupHours(Number.NaN, H0)).rejects.toThrow(RangeError);
  });
});

describe('readGroupHours', () => {
  it('sums every hour for all, native and HIP-3 markets, with the number of markets that have a row', async () => {
    await repo.upsertHour(batch(H0, 55, [sample('BTC', { oiUsd: 100, volume24hUsd: 1_000 }), sample('ETH', { oiUsd: 200, volume24hUsd: 2_000 }), sample('xyz:A', { oiUsd: 10, volume24hUsd: 20 })]));
    // The next hour has no ETH row (missing for that market) and a market with no open interest figure.
    await repo.upsertHour(batch(H0 + HOUR, 55, [sample('BTC', { oiUsd: 110, volume24hUsd: 1_100 }), sample('xyz:A', { oiUsd: null, volume24hUsd: 21 }), sample('xyz:B', { oiUsd: 5, volume24hUsd: null })]));
    const hours = await repo.readGroupHours(H0 - HOUR, H0 + 3 * HOUR);

    expect(hours).toEqual([
      {
        hourMs: H0,
        all: { markets: 3, oiMarkets: 3, oiUsd: 310, volumeMarkets: 3, volume24hUsd: 3_020 },
        native: { markets: 2, oiMarkets: 2, oiUsd: 300, volumeMarkets: 2, volume24hUsd: 3_000 },
        hip3: { markets: 1, oiMarkets: 1, oiUsd: 10, volumeMarkets: 1, volume24hUsd: 20 },
      },
      {
        hourMs: H0 + HOUR,
        all: { markets: 3, oiMarkets: 2, oiUsd: 115, volumeMarkets: 2, volume24hUsd: 1_121 },
        native: { markets: 1, oiMarkets: 1, oiUsd: 110, volumeMarkets: 1, volume24hUsd: 1_100 },
        hip3: { markets: 2, oiMarkets: 1, oiUsd: 5, volumeMarkets: 1, volume24hUsd: 21 },
      },
    ]);
  });

  it('says null, not 0, for a group that has no figure, and leaves out an hour with no row at all', async () => {
    await repo.upsertHour(batch(H0, 55, [sample('BTC', { oiUsd: null, volume24hUsd: null })]));
    await repo.upsertHour(batch(H0 + 2 * HOUR, 55, [sample('BTC')]));
    const hours = await repo.readGroupHours(H0, H0 + 3 * HOUR);
    expect(hours.map((h) => h.hourMs)).toEqual([H0, H0 + 2 * HOUR]);
    expect(hours[0].native).toEqual({ markets: 1, oiMarkets: 0, oiUsd: null, volumeMarkets: 0, volume24hUsd: null });
    expect(hours[0].hip3).toEqual({ markets: 0, oiMarkets: 0, oiUsd: null, volumeMarkets: 0, volume24hUsd: null });
  });
});

describe('deleteOlderThan', () => {
  it('deletes only the rows older than the cut, oldest first, at most a batch at a time', async () => {
    const rows = [sample('BTC'), sample('ETH'), sample('xyz:A')];
    for (const hour of [0, 1, 2, 3]) await repo.upsertHour(batch(H0 + hour * HOUR, 55, rows));
    // 12 rows. The cut is the start of hour 2: hours 0 and 1 (6 rows) go, hour 2 stays (the cut is exclusive).
    expect(await repo.deleteOlderThan(H0 + 2 * HOUR, 4)).toBe(4);
    expect((await stored()).filter((r) => r.hour < H0 + 2 * HOUR)).toHaveLength(2);
    expect(await repo.deleteOlderThan(H0 + 2 * HOUR, 4)).toBe(2);
    expect(await repo.deleteOlderThan(H0 + 2 * HOUR, 4)).toBe(0);
    expect((await stored()).map((r) => r.hour).sort()).toEqual([H0 + 2 * HOUR, H0 + 2 * HOUR, H0 + 2 * HOUR, H0 + 3 * HOUR, H0 + 3 * HOUR, H0 + 3 * HOUR]);
  });
});

describe('a session in another time zone', () => {
  it.each(['America/New_York', 'Asia/Kolkata', 'Pacific/Chatham'])('does not move an hour, in a write or a read (%s)', async (zone) => {
    await prismaHistorical.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
      const inZone = new PerpMarketHourlyRepository(tx, tx);
      const [{ timezone }] = await tx.$queryRawUnsafe<Array<{ timezone: string }>>(`SELECT current_setting('TimeZone') AS timezone`);
      expect(timezone).toBe(zone);

      await inZone.upsertHour(batch(H0 + 5 * HOUR, 55, [sample('BTC')]));
      const rows = await inZone.readMarketHours('BTC', H0, H0 + DAY);
      expect(rows.map((r) => r.hourMs)).toEqual([H0 + 5 * HOUR]);
      expect((await inZone.readGroupHours(H0, H0 + DAY)).map((g) => g.hourMs)).toEqual([H0 + 5 * HOUR]);
      // The stored instant, read back in UTC, is the hour that was written.
      const [{ utc }] = await tx.$queryRawUnsafe<Array<{ utc: string }>>(`SELECT to_char(hour_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS utc FROM perp_market_hourly`);
      expect(utc).toBe('2026-12-01T05:00:00');
    });
  });
});

describe('the size of the table', () => {
  it('holds 364 markets for 7 days of hours, each rewritten 12 times an hour as the sampler does, and says how big that is', async () => {
    const markets = Array.from({ length: 364 }, (_, i) => (i < 179 ? `M${i}` : `d${i % 4}:M${i}`));
    const rows = markets.map((market, i) => sample(market, { markPx: 10 + i / 7, oiUnits: 1_000 + i / 3, oiUsd: 1_000_000 + i * 1_234.56, volume24hUsd: 5_000_000 + i * 321.09, fundingSampled: 0.0000125 + i * 1e-9 }));
    const hours = 7 * 24;
    for (let hour = 0; hour < hours; hour++) {
      for (let pass = 0; pass < 12; pass++) await repo.upsertHour(batch(H0 + hour * HOUR, pass * 5 + 5, rows));
      // Autovacuum is not running within the seconds of a test: it is stood in for every 3 hours.
      if (hour % 3 === 2) await x('VACUUM perp_market_hourly');
    }
    const [{ n }] = await q<{ n: number }>('SELECT count(*)::int AS n FROM perp_market_hourly');
    expect(n).toBe(364 * hours);

    const size = async (): Promise<{ total: number; heap: number; indexes: number }> => {
      const [r] = await q<{ total: string; heap: string; indexes: string }>(
        `SELECT pg_total_relation_size('perp_market_hourly')::text AS total, pg_relation_size('perp_market_hourly')::text AS heap, pg_indexes_size('perp_market_hourly')::text AS indexes`
      );
      return { total: Number(r.total), heap: Number(r.heap), indexes: Number(r.indexes) };
    };
    const kept = await size();
    await x('VACUUM FULL perp_market_hourly');
    const live = await size();
    // Printed on purpose: the figures are copied to DATA_BUDGET (BK-P-37) and to the notes of the pull request.
    console.info(`perp_market_hourly, 364 markets x ${hours} h = ${n} rows, 12 writes an hour, a vacuum every 3 hours: ${JSON.stringify(kept)}; live rows only (VACUUM FULL): ${JSON.stringify(live)} (bytes)`);
    expect(live.total).toBeGreaterThan(0);
    expect(live.total).toBeLessThanOrEqual(kept.total);
  });
});
