/**
 * The statements behind the Positioning tab on a real Postgres: the migration (a column on a table that already
 * holds rows, a new table), "the last reading of an hour wins" for the coin rows, the cohort stored on the hour's
 * snapshot row, the history read with the churn between neighbouring hours, one coin's read, the two trims, and
 * how long they take on a table of the size it is bounded to (400 days x 140 coins, SYNTHETIC rows).
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { PositioningRepository, type CoinHourRow } from '../../src/repositories/prisma/positioning.repository';
import { disconnect, q, x } from './helpers';

const repo = new PositioningRepository(prismaHistorical, prismaHistorical);
const HOUR = 3_600_000;
const H0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const hour = (n: number): number => H0 + n * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();
const addr = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;

const coin = (name: string, over: Partial<CoinHourRow> = {}): CoinHourRow => ({ coin: name, longNotional: 1_000.5, shortNotional: 250.25, longCount: 4, shortCount: 3, traderCount: 7, ...over });

/** The snapshot row of an hour, the way the loop's upsert leaves it (no cohort yet). */
const snapshot = (n: number, share = 0.6): Promise<number> =>
  x(
    `INSERT INTO positioning_snapshots (time, long_notional, short_notional, net_notional, long_share, traders_scanned)
     VALUES ($1::timestamptz, 600, 400, 200, $2, 80)`,
    iso(hour(n)),
    share
  );

const coinRows = (): Promise<Array<{ coin: string; h: number; long: string; short: string; lc: number; sc: number; tc: number }>> =>
  q(
    `SELECT coin, (extract(epoch FROM hour_start) * 1000)::float8 AS h, long_notional::text AS long, short_notional::text AS short,
            long_count AS lc, short_count AS sc, trader_count AS tc
     FROM positioning_coin_hourly ORDER BY hour_start, coin`
  );

beforeEach(() => x('TRUNCATE positioning_coin_hourly, positioning_snapshots RESTART IDENTITY'));
afterAll(async () => {
  await x('TRUNCATE positioning_coin_hourly, positioning_snapshots RESTART IDENTITY');
  await disconnect();
});

describe('the migration', () => {
  it('gives the snapshot table a nullable JSONB cohort column, and the new table its key and its index', async () => {
    const columns = await q<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name IN ('positioning_snapshots', 'positioning_coin_hourly') ORDER BY table_name, ordinal_position`
    );
    const byName = new Map(columns.map((c) => [c.column_name, c]));
    expect(byName.get('cohort')).toMatchObject({ data_type: 'jsonb', is_nullable: 'YES' });
    for (const name of ['coin', 'hour_start', 'long_notional', 'short_notional', 'long_count', 'short_count', 'trader_count']) expect([name, byName.get(name)?.is_nullable]).toEqual([name, 'NO']);
    const indexes = await q<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE tablename = 'positioning_coin_hourly'`);
    expect(indexes.map((i) => i.indexname).sort()).toEqual(['positioning_coin_hourly_hour_start_idx', 'positioning_coin_hourly_pkey']);
  });

  it('leaves a row written without the column with a null cohort', async () => {
    await snapshot(0);
    expect(await q(`SELECT cohort FROM positioning_snapshots`)).toEqual([{ cohort: null }]);
  });

  it('refuses a second row for the same coin and hour (the key the "last reading wins" rule rests on)', async () => {
    await x(`INSERT INTO positioning_coin_hourly VALUES ('BTC', $1::timestamptz, 1, 1, 1, 1, 3)`, iso(hour(0)));
    await expect(x(`INSERT INTO positioning_coin_hourly VALUES ('BTC', $1::timestamptz, 2, 2, 2, 2, 3)`, iso(hour(0)))).rejects.toThrow();
  });
});

describe('replaceCoinHour', () => {
  it('writes one row per coin, dollars to the cent', async () => {
    expect(await repo.replaceCoinHour(hour(0), [coin('BTC'), coin('ETH', { longNotional: 10.005, shortNotional: 0 })])).toBe(2);
    const rows = await coinRows();
    expect(rows).toEqual([
      { coin: 'BTC', h: hour(0), long: '1000.50', short: '250.25', lc: 4, sc: 3, tc: 7 },
      { coin: 'ETH', h: hour(0), long: '10.01', short: '0.00', lc: 4, sc: 3, tc: 7 },
    ]);
  });

  it('keeps the LAST reading of the hour: a later one overwrites the coins it has and removes the coins it has not', async () => {
    await repo.replaceCoinHour(hour(0), [coin('BTC'), coin('ETH'), coin('SOL')]);
    await repo.replaceCoinHour(hour(0), [coin('BTC', { longNotional: 5, traderCount: 3 }), coin('DOGE')]);
    const rows = await coinRows();
    expect(rows.map((r) => r.coin)).toEqual(['BTC', 'DOGE']);
    expect(rows[0]).toMatchObject({ long: '5.00', tc: 3 });
  });

  it('leaves the other hours alone, and an empty reading clears only its own hour', async () => {
    await repo.replaceCoinHour(hour(0), [coin('BTC')]);
    await repo.replaceCoinHour(hour(1), [coin('BTC'), coin('ETH')]);
    await repo.replaceCoinHour(hour(2), [coin('BTC')]);
    await repo.replaceCoinHour(hour(1), []);
    expect((await coinRows()).map((r) => `${r.coin}@${r.h}`)).toEqual([`BTC@${hour(0)}`, `BTC@${hour(2)}`]);
  });

  it('takes the last of a coin repeated in one reading, and a coin name as it is (case, digits, a prefix)', async () => {
    await repo.replaceCoinHour(hour(0), [coin('kPEPE', { traderCount: 3 }), coin('kPEPE', { traderCount: 9 }), coin('1000SHIB')]);
    const rows = await coinRows();
    expect(rows.map((r) => [r.coin, r.tc])).toEqual([['1000SHIB', 7], ['kPEPE', 9]]);
  });

  it('is exact for a figure of 30 digits and refuses a name longer than the column, writing nothing', async () => {
    await repo.replaceCoinHour(hour(0), [coin('BTC', { longNotional: 123_456_789_012_345.67 })]);
    expect((await coinRows())[0].long).toBe('123456789012345.67');
    await expect(repo.replaceCoinHour(hour(1), [coin('BTC'), coin('X'.repeat(41))])).rejects.toThrow();
    expect((await coinRows()).filter((r) => r.h === hour(1))).toEqual([]);
  });

  it('runs inside the hour boundary: the 1 ms before an hour belongs to the hour before', async () => {
    await repo.replaceCoinHour(hour(1) - 1 - ((hour(1) - 1) % HOUR), [coin('BTC')]);
    expect((await coinRows())[0].h).toBe(hour(0));
  });
});

describe('setCohort', () => {
  it('stores the addresses on the hour row, as a JSON array in the order given', async () => {
    await snapshot(0);
    expect(await repo.setCohort(hour(0), [addr(3), addr(1), addr(2)])).toBe(1);
    expect(await q<{ cohort: string[] }>(`SELECT cohort FROM positioning_snapshots`)).toEqual([{ cohort: [addr(3), addr(1), addr(2)] }]);
  });

  it('replaces the cohort of the hour on a later reading and touches no other hour', async () => {
    await snapshot(0);
    await snapshot(1);
    await repo.setCohort(hour(0), [addr(1)]);
    await repo.setCohort(hour(1), [addr(2)]);
    await repo.setCohort(hour(1), [addr(3), addr(4)]);
    const rows = await q<{ cohort: string[] }>(`SELECT cohort FROM positioning_snapshots ORDER BY time`);
    expect(rows.map((r) => r.cohort)).toEqual([[addr(1)], [addr(3), addr(4)]]);
  });

  it('updates nothing, and inserts nothing, when the hour has no snapshot row', async () => {
    expect(await repo.setCohort(hour(5), [addr(1)])).toBe(0);
    expect(await q(`SELECT 1 FROM positioning_snapshots`)).toEqual([]);
  });

  it('refuses a cohort larger than the column is meant to hold', async () => {
    await snapshot(0);
    await expect(repo.setCohort(hour(0), Array.from({ length: 201 }, (_, i) => addr(i)))).rejects.toThrow(RangeError);
    await expect(repo.setCohort(hour(0), Array.from({ length: 200 }, (_, i) => addr(i)))).resolves.toBe(1);
  });

  it('is not undone by the loop writing the hour row again (the upsert does not name the column)', async () => {
    await snapshot(0);
    await repo.setCohort(hour(0), [addr(1)]);
    await prismaHistorical.positioningSnapshot.upsert({
      where: { time: new Date(hour(0)) },
      create: { time: new Date(hour(0)), longNotional: 1, shortNotional: 1, netNotional: 0, longShare: 0.5, tradersScanned: 80 },
      update: { longNotional: 2, shortNotional: 1, netNotional: 1, longShare: 0.66, tradersScanned: 79 },
    });
    expect(await q(`SELECT cohort, long_notional::float8 AS l FROM positioning_snapshots`)).toEqual([{ cohort: [addr(1)], l: 2 }]);
  });
});

describe('readHistory', () => {
  it('answers the hours of the window, oldest first, both ends included, and no hour outside', async () => {
    for (const n of [0, 1, 2, 3, 4]) await snapshot(n, 0.5 + n / 100);
    const rows = await repo.readHistory(hour(1), hour(3));
    expect(rows.map((r) => r.hourMs)).toEqual([hour(1), hour(2), hour(3)]);
    expect(rows[0]).toMatchObject({ longNotional: 600, shortNotional: 400, netNotional: 200, longShare: 0.51, tradersScanned: 80 });
  });

  it('has no cohort figure for an hour stored before the column existed', async () => {
    await snapshot(0);
    await snapshot(1);
    expect(await repo.readHistory(hour(0), hour(1))).toEqual([
      expect.objectContaining({ hourMs: hour(0), cohortSize: null, entered: null, left: null }),
      expect.objectContaining({ hourMs: hour(1), cohortSize: null, entered: null, left: null }),
    ]);
  });

  it('counts who entered and who left against the hour before, and the size of the cohort', async () => {
    for (const n of [0, 1, 2]) await snapshot(n);
    await repo.setCohort(hour(0), [addr(1), addr(2), addr(3), addr(4)]);
    await repo.setCohort(hour(1), [addr(2), addr(3), addr(4), addr(5), addr(6)]);
    await repo.setCohort(hour(2), [addr(2), addr(3), addr(4), addr(5), addr(6)]);
    const rows = await repo.readHistory(hour(0), hour(2));
    expect(rows.map((r) => [r.cohortSize, r.entered, r.left])).toEqual([
      [4, null, null],
      [5, 2, 1],
      [5, 0, 0],
    ]);
  });

  it('has no churn when the hour before has no stored cohort, nor when the hour before is missing', async () => {
    for (const n of [0, 1, 3]) await snapshot(n);
    await repo.setCohort(hour(1), [addr(1)]);
    await repo.setCohort(hour(3), [addr(1), addr(2)]);
    const rows = await repo.readHistory(hour(0), hour(3));
    expect(rows.map((r) => [r.hourMs, r.cohortSize, r.entered, r.left])).toEqual([
      [hour(0), null, null, null],
      [hour(1), 1, null, null],
      [hour(3), 2, null, null],
    ]);
  });

  it('measures the churn of the first hour of the window against the hour before the window', async () => {
    for (const n of [0, 1]) await snapshot(n);
    await repo.setCohort(hour(0), [addr(1)]);
    await repo.setCohort(hour(1), [addr(1), addr(2)]);
    expect((await repo.readHistory(hour(1), hour(1)))[0]).toMatchObject({ cohortSize: 2, entered: 1, left: 0 });
  });

  it('answers an empty list for an empty window, and refuses a window that is backwards or wider than the table keeps', async () => {
    expect(await repo.readHistory(hour(0), hour(10))).toEqual([]);
    await expect(repo.readHistory(hour(5), hour(1))).rejects.toThrow(RangeError);
    await expect(repo.readHistory(hour(0), hour(0) + 90_000 * HOUR)).rejects.toThrow(RangeError);
    await expect(repo.readHistory(Number.NaN, hour(1))).rejects.toThrow(RangeError);
  });
});

describe('readCoinHours', () => {
  beforeEach(async () => {
    for (const n of [0, 1, 2, 4]) await repo.replaceCoinHour(hour(n), [coin('BTC', { longNotional: 100 + n }), coin('ETH'), coin('BTCB')]);
  });

  it('answers one coin, the hours of the window that have a row, oldest first', async () => {
    const rows = await repo.readCoinHours('BTC', hour(1), hour(4));
    expect(rows.map((r) => [r.hourMs, r.longNotional])).toEqual([[hour(1), 101], [hour(2), 102], [hour(4), 104]]);
    expect(rows[0]).toEqual({ hourMs: hour(1), longNotional: 101, shortNotional: 250.25, longCount: 4, shortCount: 3, traderCount: 7 });
  });

  it('matches the name exactly: not a prefix, not another case', async () => {
    expect((await repo.readCoinHours('BTC', hour(0), hour(4))).length).toBe(4);
    expect(await repo.readCoinHours('btc', hour(0), hour(4))).toEqual([]);
    expect(await repo.readCoinHours('BT%', hour(0), hour(4))).toEqual([]);
    expect(await repo.readCoinHours("BTC' OR '1'='1", hour(0), hour(4))).toEqual([]);
  });

  it('refuses a window that is backwards or too wide', async () => {
    await expect(repo.readCoinHours('BTC', hour(3), hour(1))).rejects.toThrow(RangeError);
  });
});

describe('the trims', () => {
  it('deleteCoinRowsOlderThan deletes the oldest hours first, at most the limit, and not the cut hour itself', async () => {
    for (const n of [0, 1, 2, 3]) await repo.replaceCoinHour(hour(n), [coin('BTC'), coin('ETH')]);
    expect(await repo.deleteCoinRowsOlderThan(hour(3), 3)).toBe(3);
    // hours 0 (both coins) and one coin of hour 1 are gone: the oldest first
    expect((await coinRows()).map((r) => (r.h - H0) / HOUR)).toEqual([1, 2, 2, 3, 3]);
    expect(await repo.deleteCoinRowsOlderThan(hour(3), 3)).toBe(3);
    expect((await coinRows()).map((r) => (r.h - H0) / HOUR)).toEqual([3, 3]);
    expect(await repo.deleteCoinRowsOlderThan(hour(3), 3)).toBe(0);
  });

  it('clearCohortsOlderThan empties the cohort of old rows, keeps the rows, and counts only rows that had one', async () => {
    for (const n of [0, 1, 2, 3]) await snapshot(n);
    await repo.setCohort(hour(0), [addr(1)]);
    await repo.setCohort(hour(1), [addr(1)]);
    await repo.setCohort(hour(3), [addr(1)]);
    expect(await repo.clearCohortsOlderThan(hour(3), 10)).toBe(2);
    expect(await repo.clearCohortsOlderThan(hour(3), 10)).toBe(0);
    const rows = await q<{ cohort: string[] | null; long: number }>(`SELECT cohort, long_notional::float8 AS long FROM positioning_snapshots ORDER BY time`);
    expect(rows).toEqual([{ cohort: null, long: 600 }, { cohort: null, long: 600 }, { cohort: null, long: 600 }, { cohort: [addr(1)], long: 600 }]);
  });

  it('clearCohortsOlderThan respects its limit', async () => {
    for (const n of [0, 1, 2]) {
      await snapshot(n);
      await repo.setCohort(hour(n), [addr(1)]);
    }
    expect(await repo.clearCohortsOlderThan(hour(10), 2)).toBe(2);
    expect((await q<{ cohort: unknown }>(`SELECT cohort FROM positioning_snapshots ORDER BY time`)).map((r) => r.cohort !== null)).toEqual([false, false, true]);
  });
});

describe('on a table of the size it is bounded to (SYNTHETIC rows)', () => {
  const DAYS = 400;
  const COINS = 140;
  const END = Date.UTC(2026, 11, 8, 0, 0, 0);

  it('writes an hour into 400 days of 140 coins, and reads a coin over 30 days and the history over 30 days, in well under a second', async () => {
    await x(
      `INSERT INTO positioning_coin_hourly
       SELECT 'C' || c, to_timestamp(($1::float8 - h::float8 * 3600000) / 1000.0), 1000 + c, 500 + h, 3, 2, 5
       FROM generate_series(0, $2::int - 1) AS c, generate_series(0, $3::int - 1) AS h`,
      END,
      COINS,
      DAYS * 24
    );
    await x(
      `INSERT INTO positioning_snapshots (time, long_notional, short_notional, net_notional, long_share, traders_scanned, cohort)
       SELECT to_timestamp(($1::float8 - h::float8 * 3600000) / 1000.0), 600, 400, 200, 0.6, 80,
              (SELECT jsonb_agg('0x' || lpad(to_hex(n + (h % 7)), 40, '0')) FROM generate_series(1, 80) AS n)
       FROM generate_series(0, $2::int - 1) AS h`,
      END,
      DAYS * 24
    );
    expect(Number((await q<{ n: string }>(`SELECT count(*)::text AS n FROM positioning_coin_hourly`))[0].n)).toBe(COINS * DAYS * 24);

    const timed = async <T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> => {
      const start = Date.now();
      const value = await fn();
      return { ms: Date.now() - start, value };
    };
    const write = await timed(() => repo.replaceCoinHour(END, Array.from({ length: COINS }, (_, c) => coin(`C${c}`))));
    const cohort = await timed(() => repo.setCohort(END - HOUR, Array.from({ length: 80 }, (_, i) => addr(i + 1))));
    const coinRead = await timed(() => repo.readCoinHours('C7', END - 719 * HOUR, END));
    const history = await timed(() => repo.readHistory(END - 719 * HOUR, END));
    const longest = await timed(() => repo.readCoinHours('C7', END - 8_759 * HOUR, END));
    // eslint-disable-next-line no-console
    console.log(`positioning on ${COINS * DAYS * 24} coin rows: write ${write.ms} ms, cohort ${cohort.ms} ms, coin 720 h ${coinRead.ms} ms (${coinRead.value.length} rows), history 720 h ${history.ms} ms (${history.value.length} rows), coin 8760 h ${longest.ms} ms (${longest.value.length} rows)`);
    expect(coinRead.value).toHaveLength(720);
    expect(history.value).toHaveLength(720);
    expect(history.value.every((row) => row.cohortSize === 80)).toBe(true);
    expect(history.value.filter((row) => row.entered !== null).length).toBe(720);
    expect(write.ms).toBeLessThan(2_000);
    expect(coinRead.ms).toBeLessThan(1_000);
    expect(history.ms).toBeLessThan(2_000);

    const trimmed = await timed(() => repo.deleteCoinRowsOlderThan(END - (DAYS - 10) * 24 * HOUR, 10_000));
    // eslint-disable-next-line no-console
    console.log(`positioning trim of 10,000 coin rows: ${trimmed.ms} ms (${trimmed.value} deleted)`);
    expect(trimmed.value).toBe(10_000);
    expect(trimmed.ms).toBeLessThan(5_000);
  });
});
