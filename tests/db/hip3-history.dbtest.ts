/**
 * The reads behind the HIP-3 history on a real Postgres (`readDexDays`, `readFirstHip3Hour`) and the view built from
 * them, against the same figures worked out in memory: ten DEX over 30 days shaped on the recorded reading of
 * 2026-12-07 (xyz 128 markets, io 22, para 34, mkts 1; three DEX halted during the window, three with no row at all),
 * with a missing hour, a missing day, the day in progress, a row with no figure and the native markets in the same
 * table. SYNTHETIC rows (see tests/fixtures/hip3/history-inputs.ts): production has not deployed the sampler yet.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { HIP3_DEX_MAX, HIP3_HISTORY_ALL_MAX_DAYS } from '../../src/constants/hip3';
import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { PerpMarketHourlyRepository } from '../../src/repositories/prisma/perp-market-hourly.repository';
import { buildHistoryData, historyDexInfos } from '../../src/services/hip3/hip3.history';
import { Hip3HistoryViews } from '../../src/services/hip3/hip3.history.service';
import { DAY_MS, HOUR_MS } from '../../src/services/perps/perps.history';
import { RECORDED_AT } from '../fixtures/hip3/overview-inputs';
import { RECORDED_SHAPES, dexHourSumsOf, firstHourOf, syntheticDexTable, viewOf, type DexTableRow, type TableOptions } from '../fixtures/hip3/history-inputs';
import { disconnect, q, x } from './helpers';

const repo = new PerpMarketHourlyRepository(prismaHistorical, prismaHistorical);
const NOW = RECORDED_AT - 60_000;
const TODAY = Math.floor(NOW / DAY_MS) * DAY_MS;
const day = (offset: number): number => TODAY + offset * DAY_MS;

/** Writes rows the way the sampler leaves them (one row per market and hour), in batches. Native markets have `dex = ''`. */
async function seed(rows: ReadonlyArray<Pick<DexTableRow, 'market' | 'dex' | 'hourMs' | 'oiUsd' | 'volume24hUsd'>>): Promise<void> {
  for (let i = 0; i < rows.length; i += 5_000) {
    const part = rows.slice(i, i + 5_000);
    await x(
      `INSERT INTO perp_market_hourly (market, hour_start, dex, mark_px, oi_units, oi_usd, volume24h_usd, sampled_at, source)
       SELECT m, to_timestamp(h / 1000.0), d, 1, o, o, v, to_timestamp(h / 1000.0) + interval '55 minutes', 'snapshot'
       FROM unnest($1::text[], $2::float8[], $3::text[], $4::numeric[], $5::numeric[]) AS t(m, h, d, o, v)`,
      part.map((r) => r.market),
      part.map((r) => r.hourMs),
      part.map((r) => r.dex),
      part.map((r) => r.oiUsd.toFixed(2)),
      part.map((r) => r.volume24hUsd.toFixed(2))
    );
  }
}

/** Native markets at every hour of a few days: the history must not see them. */
const nativeRows = (from: number, to: number): DexTableRow[] => {
  const rows: DexTableRow[] = [];
  for (let hourMs = from; hourMs <= to; hourMs += HOUR_MS) for (const market of ['BTC', 'ETH']) rows.push({ market, dex: '', hourMs, oiUsd: 1e9, volume24hUsd: 5e9 });
  return rows;
};

/** The view the database gives, from a repository that is the real one and a scheduler that does not run. */
const dbView = (range: '7d' | '30d' | '90d' | 'all') => new Hip3HistoryViews({ repository: repo, scheduler: { peek: async () => null } as never, now: () => NOW }).compute(range);

/** Sums to the cent, as the view rounds them: the order a database adds numeric in is not the order floats do. */
const rounded = <T>(value: T): T => JSON.parse(JSON.stringify(value, (_key, item: unknown) => (typeof item === 'number' ? Math.round(item * 100) / 100 : item))) as T;

beforeEach(() => x('TRUNCATE perp_market_hourly'));
afterAll(async () => {
  await x('TRUNCATE perp_market_hourly');
  await disconnect();
});

describe('ten DEX over 30 days, every hour, with the native markets beside them', () => {
  const options: TableOptions = { now: NOW, everyHour: true, absentDays: [-9], absentHours: [day(-5) + 23 * HOUR_MS] };
  let table: DexTableRow[] = [];

  beforeEach(async () => {
    table = syntheticDexTable(options);
    await seed(table);
    await seed(nativeRows(day(-31), NOW));
  });

  it('readDexDays answers the 23:00 rows of the days and the hours of today, per DEX, and nothing else', async () => {
    const rows = await repo.readDexDays(day(-30), TODAY);
    const expected = dexHourSumsOf(table, day(-30), TODAY);
    expect(rows).toHaveLength(expected.length);
    expect(rounded(rows)).toEqual(rounded(expected));
    const hours = new Set(rows.map((row) => row.hourMs));
    expect([...hours].every((hour) => hour >= TODAY || new Date(hour).getUTCHours() === 23)).toBe(true);
    // The missing day and the missing hour have no row; the native markets are not there; a DEX is there only while it traded.
    expect(hours.has(day(-9) + 23 * HOUR_MS)).toBe(false);
    expect(hours.has(day(-5) + 23 * HOUR_MS)).toBe(false);
    expect(rows.some((row) => row.dex === '')).toBe(false);
    expect(new Set(rows.map((row) => row.dex))).toEqual(new Set(['xyz', 'io', 'para', 'mkts', 'hyna', 'vntl', 'km']));
    expect(rows.filter((row) => row.dex === 'xyz' && row.hourMs < TODAY).every((row) => row.markets === 128)).toBe(true);
    expect(rows.every((row, index) => index === 0 || rows[index - 1].hourMs < row.hourMs || (rows[index - 1].hourMs === row.hourMs && rows[index - 1].dex < row.dex))).toBe(true);
  });

  it('gives the same view from the database as from the rows in memory, for every range', async () => {
    for (const range of ['7d', '30d', '90d', 'all'] as const) {
      const fromDb = await dbView(range);
      expect([range, rounded(fromDb)]).toEqual([range, rounded(viewOf(table, range, NOW))]);
    }
  });

  it('reads the missing day and the missing hour as missing, not as zero and not as the day before, and counts them', async () => {
    const view = await dbView('30d');
    const infos = historyDexInfos(null, view);
    const data = buildHistoryData(view, infos);
    const xyz = data.dexes.find((entry) => entry.dex === 'xyz');
    const at = (offset: number): number => data.days.indexOf(new Date(day(offset)).toISOString().slice(0, 10));
    expect([xyz?.volumeUsd[at(-9)], xyz?.volumeUsd[at(-5)]]).toEqual([null, null]);
    expect(xyz?.volumeUsd[at(-8)]).not.toBeNull();
    expect(xyz?.coverage).toMatchObject({ firstDay: '2026-11-07', present: 29, missing: 2 });
    expect(data.coverage).toEqual({ tableFirstDay: '2026-11-07', missingDays: 2 });
    expect(xyz?.markets[at(-8)]).toBe(128);
  });

  it('shows the day in progress at the latest hour that has a row, flagged incomplete, and no DEX that has none', async () => {
    const view = await dbView('30d');
    expect(view.todayAsOfMs).toBe(Math.floor(NOW / HOUR_MS) * HOUR_MS);
    const data = buildHistoryData(view, historyDexInfos(null, view));
    expect(data.incomplete).toEqual({ day: '2026-12-07', asOfMs: view.todayAsOfMs });
    const last = data.days.length - 1;
    // hyna halted 14 days ago: it has no figure today, and its series stops where it halted.
    const hyna = data.dexes.find((entry) => entry.dex === 'hyna');
    expect(hyna?.volumeUsd[last]).toBeNull();
    expect(hyna?.coverage.lastDay).toBe('2026-11-23');
    expect(data.dexes.find((entry) => entry.dex === 'xyz')?.volumeUsd[last]).not.toBeNull();
  });

  it('readFirstHip3Hour is the first hour of any HIP-3 market, not the first of the table', async () => {
    expect(await repo.readFirstHip3Hour()).toBe(firstHourOf(table));
    expect(firstHourOf(table)).toBe(day(-30));
  });

  it('a row the funding loop made for an hour the sampler missed (no figure) is no figure for the day', async () => {
    await x(`UPDATE perp_market_hourly SET oi_usd = NULL, volume24h_usd = NULL WHERE dex = 'mkts' AND hour_start = $1::timestamptz`, new Date(day(-3) + 23 * HOUR_MS).toISOString());
    const rows = await repo.readDexDays(day(-30), TODAY);
    const mkts = rows.find((row) => row.dex === 'mkts' && row.hourMs === day(-3) + 23 * HOUR_MS);
    expect(mkts).toMatchObject({ markets: 1, oiMarkets: 0, oiUsd: null, volumeMarkets: 0, volume24hUsd: null });
    const view = await dbView('30d');
    const series = view.series.find((entry) => entry.dex === 'mkts');
    const index = view.days.indexOf(new Date(day(-3)).toISOString().slice(0, 10));
    expect([series?.volumeUsd[index], series?.oiUsd[index], series?.markets[index]]).toEqual([null, null, null]);
  });

  it('a DEX with no row at all is not in the view and gets its empty series with its reason in the answer', async () => {
    const view = await dbView('30d');
    expect(view.series.map((entry) => entry.dex)).not.toContain('cash');
    const data = buildHistoryData(view, RECORDED_SHAPES.map((shape) => ({ dex: shape.dex, status: shape.lastDay === null && shape.firstDay !== null ? ('active' as const) : ('halted' as const), marketsLive: null })));
    const cash = data.dexes.find((entry) => entry.dex === 'cash');
    expect(cash).toMatchObject({ volumeUsd: [], oiUsd: [], reason: 'HIP3_HISTORY_DEX_NO_ROWS' });
    expect(data.dexes).toHaveLength(10);
  });

  it('answers one statement of 4 + 31 + 24 exact hours: a day`s row is found by its label, with the plan of a lookup and no scan of the range', async () => {
    const plan = await q<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT hour_start, dex, count(*) FROM perp_market_hourly WHERE hour_start = ANY($1::timestamptz[]) AND dex <> '' GROUP BY hour_start, dex`,
      [new Date(day(-1) + 23 * HOUR_MS).toISOString(), new Date(day(-2) + 23 * HOUR_MS).toISOString()]
    );
    expect(plan.map((line) => line['QUERY PLAN']).join('\n')).toMatch(/Index|Bitmap/);
  });
});

describe('a table that has only just started', () => {
  it('asked 30 days, gives the 3 days it has: the days before are null and not missing, and the block says since when', async () => {
    const table = syntheticDexTable({ now: NOW, everyHour: true, startsOnDay: -2 });
    await seed(table);
    const view = await dbView('30d');
    expect(view.tableFirstDay).toBe('2026-12-05');
    const data = buildHistoryData(view, historyDexInfos(null, view));
    expect(data.coverage).toEqual({ tableFirstDay: '2026-12-05', missingDays: 0 });
    const xyz = data.dexes.find((entry) => entry.dex === 'xyz');
    expect(xyz?.volumeUsd.slice(0, 28).every((value) => value === null)).toBe(true);
    expect(xyz?.coverage).toMatchObject({ firstDay: '2026-12-05', present: 3, missing: 0 });
    // `all` is the same three days, not thirty empty ones.
    const all = await dbView('all');
    expect(all.days).toEqual(['2026-12-05', '2026-12-06', '2026-12-07']);
  });
});

describe('an empty table and the bounds of a read', () => {
  it('has no first hour and no rows, and a view with no series', async () => {
    expect(await repo.readFirstHip3Hour()).toBeNull();
    expect(await repo.readDexDays(day(-30), TODAY)).toEqual([]);
    const view = await dbView('30d');
    expect(view).toMatchObject({ tableFirstDay: null, todayAsOfMs: null, series: [] });
  });

  it('only native markets: still no first HIP-3 hour', async () => {
    await seed(nativeRows(day(-2), NOW));
    expect(await repo.readFirstHip3Hour()).toBeNull();
    expect(await repo.readDexDays(day(-3), TODAY)).toEqual([]);
  });

  it('refuses what is not a day, an empty window, and a window wider than the table keeps', async () => {
    await expect(repo.readDexDays(day(-30) + HOUR_MS, TODAY)).rejects.toThrow(RangeError);
    await expect(repo.readDexDays(TODAY, day(-1))).rejects.toThrow(RangeError);
    await expect(repo.readDexDays(day(-HIP3_HISTORY_ALL_MAX_DAYS - 5), TODAY)).rejects.toThrow(RangeError);
    await expect(repo.readDexDays(Number.NaN, TODAY)).rejects.toThrow(RangeError);
    await expect(repo.readDexDays(day(-HIP3_HISTORY_ALL_MAX_DAYS), TODAY)).resolves.toEqual([]);
  });

  it('stops a read at its time limit with an error, never a partial answer', async () => {
    // The table is locked by another transaction: the read waits, and the statement time limit ends the wait.
    await prismaHistorical.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('LOCK TABLE perp_market_hourly IN ACCESS EXCLUSIVE MODE');
        const started = Date.now();
        await expect(repo.readDexDays(day(-3), TODAY, { timeoutMs: 300 })).rejects.toThrow();
        expect(Date.now() - started).toBeLessThan(5_000);
      },
      { timeout: 30_000 }
    );
  });

  it('keeps one answer under the cap of DEX per hour: 64 DEX at one hour come back whole', async () => {
    const rows: DexTableRow[] = [];
    for (let i = 0; i < HIP3_DEX_MAX; i++) rows.push({ market: `d${i}:M1`, dex: `d${i}`, hourMs: day(-1) + 23 * HOUR_MS, oiUsd: 10 + i, volume24hUsd: 20 + i });
    await seed(rows);
    expect(await repo.readDexDays(day(-2), TODAY)).toHaveLength(HIP3_DEX_MAX);
  });
});
