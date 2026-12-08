/**
 * The statements of the Liquidity tab's hourly table on a real Postgres: that the migrations, run from scratch, made the
 * table; that a book read inserts and a later one of the same hour overwrites (an older one does not, a null stays null)
 * without touching the slip columns the order-cost read writes (and the other way round, concurrent writers included);
 * the history read with its gaps; the retention deletion; that a session time zone never moves an hour; and how big the
 * table is and how long the 720-hour read takes with every market of the table for 400 days.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { PerpLiquidityHourlyRepository } from '../../src/repositories/prisma/perp-liquidity-hourly.repository';
import { buildSeries, type HourSample, type SlipSample } from '../../src/services/perps/perps.liquidity';
import { disconnect, q, x } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const H0 = Date.UTC(2026, 11, 1, 0);
const repo = new PerpLiquidityHourlyRepository(prismaHistorical, prismaHistorical);

const book = (market: string, hourMs: number, minutes: number, over: Partial<HourSample> = {}): HourSample => ({
  market,
  hourMs,
  sampledAt: hourMs + minutes * 60_000,
  midPx: 46508.5,
  spreadBp: 0.215,
  bid10Usd: 2_829_614.11,
  ask10Usd: 2_790_150.67,
  bid50Usd: 6_471_417,
  ask50Usd: 7_228_694.56,
  bid100Usd: 7_656_270.39,
  ask100Usd: 7_807_463.22,
  ...over,
});
const slip = (market: string, hourMs: number, over: Partial<SlipSample> = {}): SlipSample => ({ market, hourMs, slip10kBp: 0.4, slip100kBp: 1.2, slip1mBp: 6.5, ...over });

interface Stored {
  market: string;
  hour: number;
  mid_px: string | null;
  spread_bp: string | null;
  bid10_usd: string | null;
  ask100_usd: string | null;
  slip10k_bp: string | null;
  slip100k_bp: string | null;
  slip1m_bp: string | null;
  sampled_at: number | null;
}
const stored = (): Promise<Stored[]> =>
  q<Stored>(
    `SELECT market, (extract(epoch FROM hour_start) * 1000)::float8 AS hour, mid_px::text, spread_bp::text, bid10_usd::text, ask100_usd::text,
            slip10k_bp::text, slip100k_bp::text, slip1m_bp::text, (extract(epoch FROM sampled_at) * 1000)::float8 AS sampled_at
     FROM perp_liquidity_hourly ORDER BY market, hour_start`
  );

beforeEach(() => x('TRUNCATE perp_liquidity_hourly'));
afterAll(async () => {
  await x('TRUNCATE perp_liquidity_hourly');
  await disconnect();
});

describe('the migration', () => {
  it('made the table, with a primary key on (market, hour) and an index on the hour', async () => {
    const columns = await q<{ column_name: string; data_type: string; is_nullable: string; numeric_precision: number | null; numeric_scale: number | null }>(
      `SELECT column_name, data_type, is_nullable, numeric_precision, numeric_scale
       FROM information_schema.columns WHERE table_name = 'perp_liquidity_hourly' ORDER BY ordinal_position`
    );
    expect(columns.map((c) => [c.column_name, c.is_nullable, c.numeric_precision, c.numeric_scale])).toEqual([
      ['market', 'NO', null, null],
      ['hour_start', 'NO', null, null],
      ['mid_px', 'YES', 30, 10],
      ['spread_bp', 'YES', 14, 4],
      ['bid10_usd', 'YES', 30, 2],
      ['ask10_usd', 'YES', 30, 2],
      ['bid50_usd', 'YES', 30, 2],
      ['ask50_usd', 'YES', 30, 2],
      ['bid100_usd', 'YES', 30, 2],
      ['ask100_usd', 'YES', 30, 2],
      ['slip10k_bp', 'YES', 14, 4],
      ['slip100k_bp', 'YES', 14, 4],
      ['slip1m_bp', 'YES', 14, 4],
      ['sampled_at', 'YES', null, null],
    ]);
    const indexes = await q<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE tablename = 'perp_liquidity_hourly' ORDER BY indexname`);
    expect(indexes.map((i) => i.indexdef)).toEqual([
      expect.stringContaining('perp_liquidity_hourly_hour_start_idx ON public.perp_liquidity_hourly USING btree (hour_start)'),
      expect.stringContaining('perp_liquidity_hourly_pkey ON public.perp_liquidity_hourly USING btree (market, hour_start)'),
    ]);
  });
});

describe('upsertBooks', () => {
  it('inserts a read, and a later read of the same hour overwrites the whole book part, a null included', async () => {
    expect(await repo.upsertBooks([book('BTC', H0, 1)])).toBe(1);
    expect((await stored())[0]).toMatchObject({ market: 'BTC', hour: H0, mid_px: '46508.5000000000', spread_bp: '0.2150', bid10_usd: '2829614.11', sampled_at: H0 + 60_000 });
    await repo.upsertBooks([book('BTC', H0, 52, { midPx: 46600, bid10Usd: null })]);
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ mid_px: '46600.0000000000', bid10_usd: null, sampled_at: H0 + 52 * 60_000, ask100_usd: '7807463.22' });
  });

  it('never puts an older read back, and an equal time is the later write', async () => {
    await repo.upsertBooks([book('BTC', H0, 52, { midPx: 2 })]);
    expect(await repo.upsertBooks([book('BTC', H0, 10, { midPx: 1 })])).toBe(0);
    expect((await stored())[0].mid_px).toBe('2.0000000000');
    await repo.upsertBooks([book('BTC', H0, 52, { midPx: 3 })]);
    expect((await stored())[0].mid_px).toBe('3.0000000000');
  });

  it('keeps the newest of a market listed twice in a batch, and writes many markets in one statement', async () => {
    await repo.upsertBooks([book('A', H0, 5, { midPx: 1 }), book('A', H0, 9, { midPx: 2 }), book('A', H0, 7, { midPx: 3 }), book('xyz:B', H0, 5), book('C', H0 + HOUR, 5)]);
    const rows = await stored();
    expect(rows.map((r) => [r.market, r.hour])).toEqual([['A', H0], ['C', H0 + HOUR], ['xyz:B', H0]]);
    expect(rows[0].mid_px).toBe('2.0000000000');
    expect(await repo.upsertBooks([])).toBe(0);
  });

  it('stores a figure that is not finite as null, and rounds as the column says', async () => {
    await repo.upsertBooks([book('A', H0, 1, { spreadBp: Number.NaN, bid10Usd: 1.006, ask10Usd: Number.POSITIVE_INFINITY })]);
    const rows = await q<{ spread_bp: string | null; bid10_usd: string | null; ask10_usd: string | null }>('SELECT spread_bp::text, bid10_usd::text, ask10_usd::text FROM perp_liquidity_hourly');
    expect(rows[0]).toEqual({ spread_bp: null, bid10_usd: '1.01', ask10_usd: null });
  });
});

describe('upsertSlips', () => {
  it('creates a row with the slip columns only (no book yet), and the book read that follows fills the book part without erasing the slips', async () => {
    await repo.upsertSlips([slip('BTC', H0)]);
    expect((await stored())[0]).toMatchObject({ mid_px: null, sampled_at: null, slip10k_bp: '0.4000', slip100k_bp: '1.2000', slip1m_bp: '6.5000' });
    await repo.upsertBooks([book('BTC', H0, 3)]);
    expect((await stored())[0]).toMatchObject({ mid_px: '46508.5000000000', sampled_at: H0 + 180_000, slip10k_bp: '0.4000', slip1m_bp: '6.5000' });
  });

  it('replaces a size that has a new figure and keeps the stored one for a size with none, and never touches the book part', async () => {
    await repo.upsertBooks([book('BTC', H0, 3)]);
    await repo.upsertSlips([slip('BTC', H0)]);
    await repo.upsertSlips([slip('BTC', H0, { slip10kBp: null, slip100kBp: 2.5, slip1mBp: null })]);
    expect((await stored())[0]).toMatchObject({ mid_px: '46508.5000000000', bid10_usd: '2829614.11', slip10k_bp: '0.4000', slip100k_bp: '2.5000', slip1m_bp: '6.5000' });
  });

  it('is safe against the books loop writing the same row at the same time: both parts end up in the row', async () => {
    for (let hour = 0; hour < 40; hour++) {
      await Promise.all([repo.upsertBooks([book('BTC', H0 + hour * HOUR, 5)]), repo.upsertSlips([slip('BTC', H0 + hour * HOUR)])]);
    }
    const rows = await stored();
    expect(rows).toHaveLength(40);
    expect(rows.every((r) => r.mid_px !== null && r.slip100k_bp === '1.2000' && r.sampled_at !== null)).toBe(true);
  });
});

describe('readHours', () => {
  it('returns the hours of one market in the window, oldest first, as numbers, with an hour it lacks absent', async () => {
    await repo.upsertBooks([book('BTC', H0 + 2 * HOUR, 5), book('BTC', H0, 5), book('BTC', H0 + 5 * HOUR, 5), book('ETH', H0 + HOUR, 5)]);
    await repo.upsertSlips([slip('BTC', H0 + 2 * HOUR)]);
    const rows = await repo.readHours('BTC', H0, H0 + 5 * HOUR, { timeoutMs: 5_000 });
    expect(rows.map((r) => r.hourMs)).toEqual([H0, H0 + 2 * HOUR, H0 + 5 * HOUR]);
    expect(rows[1]).toMatchObject({ midPx: 46508.5, spreadBp: 0.215, bid10Usd: 2829614.11, ask100Usd: 7807463.22, slip10kBp: 0.4, slip100kBp: 1.2, slip1mBp: 6.5 });
    expect(rows[0].slip10kBp).toBeNull();
    expect(await repo.readHours('BTC', H0 + 3 * HOUR, H0 + 4 * HOUR)).toEqual([]);
  });

  it('gives the series its gaps from the real rows: a missing hour after the first sample is a gap, the hours before it are not', async () => {
    const last = H0 + 23 * HOUR;
    await repo.upsertBooks([10, 11, 12, 15, 20, 23].map((h) => book('BTC', H0 + h * HOUR, 5)));
    const series = buildSeries(await repo.readHours('BTC', H0, last), last, 24);
    expect(series.coverage).toMatchObject({ firstHourMs: H0 + 10 * HOUR, lastHourMs: last, present: 6, missingHours: 8 });
    expect(series.gaps.map((gap) => [gap.fromMs, gap.toMs])).toEqual([[H0 + 13 * HOUR, H0 + 14 * HOUR], [H0 + 16 * HOUR, H0 + 19 * HOUR], [H0 + 21 * HOUR, H0 + 22 * HOUR]]);
    expect(series.midPx.slice(0, 10).every((value) => value === null)).toBe(true);
    expect(series.midPx[23]).toBe(46508.5);
  });

  it('refuses an empty window and a window wider than the table keeps', async () => {
    await expect(repo.readHours('BTC', H0 + HOUR, H0)).rejects.toThrow(RangeError);
    await expect(repo.readHours('BTC', H0 - 500 * DAY, H0)).rejects.toThrow(RangeError);
  });

  it('does not let a market name act as SQL', async () => {
    await repo.upsertBooks([book('BTC', H0, 5)]);
    expect(await repo.readHours("BTC' OR '1'='1", H0, H0 + HOUR)).toEqual([]);
    expect(await stored()).toHaveLength(1);
  });

  it('is not moved by the session time zone, a half hour one included', async () => {
    await repo.upsertBooks([book('BTC', H0, 5)]);
    for (const zone of ['UTC', 'Asia/Kolkata', 'America/St_Johns', 'Pacific/Chatham']) {
      const rows = await prismaHistorical.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
        const writer = new PerpLiquidityHourlyRepository(tx as never, tx as never);
        await writer.upsertBooks([book('ETH', H0 + HOUR, 5)]);
        return writer.readHours('ETH', H0 + HOUR, H0 + HOUR);
      });
      expect([zone, rows.map((r) => r.hourMs)]).toEqual([zone, [H0 + HOUR]]);
    }
  });
});

describe('deleteOlderThan', () => {
  it('deletes the rows before the cut, oldest first, a batch at a time, and stops short', async () => {
    await repo.upsertBooks(Array.from({ length: 30 }, (_, i) => book('BTC', H0 + i * HOUR, 5)));
    const cut = H0 + 20 * HOUR;
    expect(await repo.deleteOlderThan(cut, 8)).toBe(8);
    expect(await repo.deleteOlderThan(cut, 8)).toBe(8);
    expect(await repo.deleteOlderThan(cut, 8)).toBe(4);
    expect(await repo.deleteOlderThan(cut, 8)).toBe(0);
    const left = await stored();
    expect(left).toHaveLength(10);
    expect(left[0].hour).toBe(cut);
  });
});

describe('size and speed, 364 markets for 400 days', () => {
  const MARKETS = 364;
  const DAYS = 400;
  const LAST = Math.floor(Date.now() / HOUR) * HOUR - HOUR;

  it('holds 3.49 million rows and reads the 720-hour window of a market in milliseconds', async () => {
    await x('TRUNCATE perp_liquidity_hourly');
    const started = Date.now();
    // Figures that look like the real ones: a mid with the digits a price has, depths of millions to a few thousand dollars.
    await x(
      `INSERT INTO perp_liquidity_hourly
         (market, hour_start, mid_px, spread_bp, bid10_usd, ask10_usd, bid50_usd, ask50_usd, bid100_usd, ask100_usd, slip10k_bp, slip100k_bp, slip1m_bp, sampled_at)
       SELECT 'M' || lpad(m::text, 3, '0'), to_timestamp(($1::bigint + h::bigint * 3600000) / 1000.0),
              round((random() * 90000)::numeric, 4), round((random() * 20)::numeric, 4),
              round((random() * 3000000)::numeric, 2), round((random() * 3000000)::numeric, 2),
              round((random() * 7000000)::numeric, 2), round((random() * 7000000)::numeric, 2),
              round((random() * 9000000)::numeric, 2), round((random() * 9000000)::numeric, 2),
              CASE WHEN m < 48 THEN round((random() * 5)::numeric, 4) END, CASE WHEN m < 48 THEN round((random() * 12)::numeric, 4) END,
              CASE WHEN m < 8 THEN round((random() * 60)::numeric, 4) END,
              to_timestamp(($1::bigint + h::bigint * 3600000 + 3000000) / 1000.0)
       FROM generate_series(1, ${MARKETS}) m, generate_series(0, ${DAYS * 24 - 1}) h`,
      LAST - (DAYS * 24 - 1) * HOUR
    );
    await x('ANALYZE perp_liquidity_hourly');
    const [count] = await q<{ n: number }>('SELECT count(*)::int AS n FROM perp_liquidity_hourly');
    expect(count.n).toBe(MARKETS * DAYS * 24);
    const [size] = await q<{ table_bytes: number; index_bytes: number; total_bytes: number; avg_row: number }>(
      `SELECT pg_table_size('perp_liquidity_hourly')::float8 AS table_bytes, pg_indexes_size('perp_liquidity_hourly')::float8 AS index_bytes,
              pg_total_relation_size('perp_liquidity_hourly')::float8 AS total_bytes,
              (SELECT avg(pg_column_size(t.*)) FROM (SELECT * FROM perp_liquidity_hourly LIMIT 20000) t)::float8 AS avg_row`
    );
    const mb = (bytes: number) => Math.round(bytes / 1048576);
    // eslint-disable-next-line no-console
    console.log(
      `liquidity table: ${count.n} rows, load ${Math.round((Date.now() - started) / 1000)} s, table ${mb(size.table_bytes)} MB, indexes ${mb(size.index_bytes)} MB, total ${mb(size.total_bytes)} MB, ` +
        `row payload avg ${Math.round(size.avg_row)} B, ${Math.round(size.total_bytes / count.n)} B per row with indexes, ${mb((size.total_bytes / DAYS) * 365)} MB a year`
    );

    const timings: number[] = [];
    for (const market of ['M001', 'M048', 'M201', 'M364', 'M101']) {
      for (let run = 0; run < 3; run++) {
        const at = process.hrtime.bigint();
        const rows = await repo.readHours(market, LAST - 719 * HOUR, LAST, { timeoutMs: 8_000 });
        timings.push(Number(process.hrtime.bigint() - at) / 1e6);
        expect(rows).toHaveLength(720);
      }
    }
    const sorted = [...timings].sort((a, b) => a - b);
    // eslint-disable-next-line no-console
    console.log(`720-hour read: ${timings.length} reads, median ${sorted[Math.floor(sorted.length / 2)].toFixed(1)} ms, max ${sorted[sorted.length - 1].toFixed(1)} ms, min ${sorted[0].toFixed(1)} ms`);
    expect(sorted[sorted.length - 1]).toBeLessThan(2_000);

    const plan = await q<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) SELECT * FROM perp_liquidity_hourly WHERE market = 'M201' AND hour_start >= to_timestamp(${(LAST - 719 * HOUR) / 1000}) AND hour_start <= to_timestamp(${LAST / 1000}) ORDER BY hour_start`
    );
    // eslint-disable-next-line no-console
    console.log(plan.map((line) => line['QUERY PLAN']).join('\n'));
    expect(plan.map((line) => line['QUERY PLAN']).join('\n')).toMatch(/Index Scan|Index Only Scan|Bitmap/);
  });

  it('counts the dead rows of a day of the real write pattern: tier A written twice an hour, the others once', async () => {
    // One day: the first read of each hour inserts a new row (no dead row), the close sample of tier A updates it (one dead row).
    await x('VACUUM (FREEZE) perp_liquidity_hourly');
    await x('SELECT pg_stat_force_next_flush()');
    const before = (await q<{ dead: number; upd: number; ins: number }>(`SELECT n_dead_tup::int AS dead, n_tup_upd::int AS upd, n_tup_ins::int AS ins FROM pg_stat_user_tables WHERE relname = 'perp_liquidity_hourly'`))[0];
    const day = LAST + HOUR;
    const writes: HourSample[] = [];
    for (let hour = 0; hour < 24; hour++) {
      for (let m = 0; m < MARKETS; m++) writes.push(book(`N${String(m).padStart(3, '0')}`, day + hour * HOUR, 1));
    }
    for (let i = 0; i < writes.length; i += 2_000) await repo.upsertBooks(writes.slice(i, i + 2_000));
    const closing: HourSample[] = [];
    for (let hour = 0; hour < 24; hour++) {
      for (let m = 0; m < 48; m++) closing.push(book(`N${String(m).padStart(3, '0')}`, day + hour * HOUR, 52, { midPx: 5 }));
    }
    for (let i = 0; i < closing.length; i += 2_000) await repo.upsertBooks(closing.slice(i, i + 2_000));
    await x('SELECT pg_stat_force_next_flush()');
    const after = (await q<{ dead: number; upd: number; ins: number }>(`SELECT n_dead_tup::int AS dead, n_tup_upd::int AS upd, n_tup_ins::int AS ins FROM pg_stat_user_tables WHERE relname = 'perp_liquidity_hourly'`))[0];
    // eslint-disable-next-line no-console
    console.log(`a day of writes: ${after.ins - before.ins} inserts, ${after.upd - before.upd} updates, ${after.dead - before.dead} dead rows`);
    expect(after.ins - before.ins).toBe(MARKETS * 24);
    expect(after.upd - before.upd).toBe(48 * 24);
  });
});
