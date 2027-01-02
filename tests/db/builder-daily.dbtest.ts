/**
 * The statements of `BuilderDailyRepository` on a real Postgres, run on the real daily rows of 2026-11-15 to 2026-12-19
 * (`tests/fixtures/builder-codes/trends-daily-2026-12-19.json`): the history read returns what a recount written in plain
 * loops returns (days, concentration sums, largest builders, cells), for 30 days, all the table and an empty table, and a
 * session time zone never moves a day. Only the builder tables are needed (migration `builder_growth`).
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { BuilderDailyRepository } from '../../src/repositories/prisma/builder-daily.repository';
import { historyOf, HISTORY_AT, HISTORY_END, ownDaysOf, REAL_BUILDERS, REAL_ROWS } from '../fixtures/builder-codes/trends';
import { disconnect, q, x } from './helpers';

const repo = new BuilderDailyRepository(prismaHistorical);
const base = { closedDay: HISTORY_END, weeksFrom: '2026-11-15', lookbackDays: 200, largest: 12, rateDays: 30, timeoutMs: 8_000 };

const seed = async (): Promise<void> => {
  await x('TRUNCATE builder_daily, builder_tracked RESTART IDENTITY');
  for (const builder of REAL_BUILDERS) await x('INSERT INTO builder_tracked (id, address, name, cursor) VALUES ($1, $2, $3, $4::date)', builder.id, builder.address, builder.name, HISTORY_END);
  await x(
    `INSERT INTO builder_daily (builder_id, day, fees, volume, fills, users, new_users)
     SELECT t.b, t.d::date, t.f, t.v, t.fl, t.u, t.n FROM unnest($1::int[], $2::text[], $3::numeric[], $4::numeric[], $5::int[], $6::int[], $7::int[]) AS t(b, d, f, v, fl, u, n)`,
    REAL_ROWS.map((r) => r.builderId),
    REAL_ROWS.map((r) => r.day),
    REAL_ROWS.map((r) => r.fees),
    REAL_ROWS.map((r) => r.volume),
    REAL_ROWS.map((r) => r.fills),
    REAL_ROWS.map((r) => r.users),
    REAL_ROWS.map((r) => r.newUsers)
  );
};

const sortCells = <T extends { bid: number; day: string }>(cells: T[]) => [...cells].sort((a, b) => a.bid - b.bid || a.day.localeCompare(b.day));
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));

afterAll(disconnect);

describe('the history read on real rows', () => {
  beforeAll(seed);

  it.each([
    ['30 days', 30],
    ['all the table', null],
  ] as const)('%s: the same days, largest builders and cells as the recount', async (_, rangeDays) => {
    const got = await repo.readHistory({ ...base, rangeDays }, HISTORY_AT);
    const want = historyOf(REAL_ROWS, REAL_BUILDERS, { rangeDays, end: HISTORY_END });
    expect(got.firstDay).toBe(want.firstDay);
    expect(got.start).toBe(want.start);
    expect(got.end).toBe(want.end);
    expect(got.tracked).toBe(want.tracked);
    expect(got.behind).toEqual([]);
    expect(got.largest.every((l) => l.readTo === HISTORY_END)).toBe(true);
    expect(got.buildersInRange).toBe(want.buildersInRange);
    expect(near(got.othersTotal, want.othersTotal)).toBe(true);
    expect(got.days.map((d) => d.day)).toEqual(want.days.map((d) => d.day));
    got.days.forEach((d, i) => {
      const w = want.days[i];
      expect([d.rows, d.active, d.pairs, d.newPairs]).toEqual([w.rows, w.active, w.pairs, w.newPairs]);
      for (const key of ['fees', 'top1', 'top5', 'top10'] as const) expect(near(d[key], w[key])).toBe(true);
    });
    expect(got.largest.map((l) => [l.id, l.address, l.name])).toEqual(want.largest.map((l) => [l.id, l.address, l.name]));
    expect(got.largest.every((l, i) => near(l.total, want.largest[i].total))).toBe(true);
    const a = sortCells(got.cells);
    const b = sortCells(want.cells);
    expect(a.map((c) => [c.bid, c.day])).toEqual(b.map((c) => [c.bid, c.day]));
    expect(a.every((c, i) => near(c.fees, b[i].fees))).toBe(true);
    // The fee rates: the last 30 days whatever the range.
    expect(got.rates.start).toBe('2026-11-20');
    expect(got.rates.largest.map((l) => [l.id, l.address, l.name])).toEqual(want.rates.largest.map((l) => [l.id, l.address, l.name]));
    const [r, w] = [sortCells(got.rates.cells), sortCells(want.rates.cells)];
    expect(r.map((c) => [c.bid, c.day])).toEqual(w.map((c) => [c.bid, c.day]));
    expect(r.every((c, i) => near(c.fees, w[i].fees) && near(c.volume, w[i].volume))).toBe(true);
  });

  it('ends on the last stored day while the files are on time, on yesterday once the table is late', async () => {
    const onTime = await repo.readHistory({ ...base, closedDay: '2026-12-21', rangeDays: 30 }, HISTORY_AT);
    expect([onTime.start, onTime.end]).toEqual(['2026-11-20', HISTORY_END]);
    const late = await repo.readHistory({ ...base, closedDay: '2026-12-24', rangeDays: 30 }, HISTORY_AT);
    expect([late.start, late.end]).toEqual(['2026-11-25', '2026-12-24']);
  });

  it('gives each day the files of some builders stop on before the last stored day, with how many stop there, the oldest first', async () => {
    const read = async () => (await repo.readHistory({ ...base, rangeDays: 30 }, HISTORY_AT)).behind;
    await x("UPDATE builder_tracked SET cursor = '2026-12-18' WHERE id > 1");
    await x("UPDATE builder_tracked SET cursor = '2026-12-10' WHERE id = 2");
    const others = REAL_BUILDERS.filter((builder) => builder.id > 2).length;
    expect(await read()).toEqual([{ readTo: '2026-12-10', builders: 1 }, { readTo: '2026-12-18', builders: others }]);
    await x('UPDATE builder_tracked SET cursor = NULL WHERE id = 3');
    expect(await read()).toEqual([{ readTo: null, builders: 1 }, { readTo: '2026-12-10', builders: 1 }, { readTo: '2026-12-18', builders: others - 1 }]);
    await x('UPDATE builder_tracked SET cursor = $1::date', HISTORY_END);
    expect(await read()).toEqual([]);
  });

  it('does not move a day with the session time zone', async () => {
    await x(`ALTER DATABASE ${(await q<{ d: string }>('SELECT current_database() AS d'))[0].d} SET timezone TO 'Pacific/Kiritimati'`);
    try {
      await prismaHistorical.$disconnect();
      const got = await repo.readHistory({ ...base, rangeDays: 30 }, HISTORY_AT);
      expect(got.days[got.days.length - 1].day).toBe(HISTORY_END);
      expect(got.start).toBe('2026-11-20');
    } finally {
      await x(`ALTER DATABASE ${(await q<{ d: string }>('SELECT current_database() AS d'))[0].d} RESET timezone`);
      await prismaHistorical.$disconnect();
    }
  });

  it('reads one builder with the total of each day beside it, and an unknown address as not tracked', async () => {
    await x('UPDATE builder_tracked SET cursor = $1::date WHERE id = 1', HISTORY_END);
    const days = { from: '2026-11-20', to: '2026-12-20' };
    const got = await repo.readBuilderDays({ address: REAL_BUILDERS[0].address, ...days, timeoutMs: 2_000 }, HISTORY_AT);
    const want = ownDaysOf(REAL_ROWS, 1, days);
    expect(got).toMatchObject({ readAt: HISTORY_AT, tracked: true, cursor: HISTORY_END, firstDay: '2026-11-15' });
    expect(got.rows.map((row) => [row.day, row.users])).toEqual(want.rows.map((row) => [row.day, row.users]));
    expect(got.rows).toHaveLength(30);
    expect(got.rows.every((row, i) => near(row.fees, want.rows[i].fees))).toBe(true);
    expect(got.rows.map((row) => row.newUsers)).toEqual(want.rows.map((row) => row.newUsers));
    expect(got.rows.every((row, i) => near(row.volume, want.rows[i].volume))).toBe(true);
    expect(got.months.map((row) => row.month)).toEqual(['2026-11', '2026-12']);
    expect(got.months.every((row, i) => near(row.fees, want.months[i].fees))).toBe(true);
    expect(got.monthDays).toEqual(want.monthDays);
    expect(got.all.map((row) => row.day)).toEqual(want.all.map((row) => row.day));
    expect(got.all.every((row, i) => near(row.fees, want.all[i].fees))).toBe(true);
    // A builder found but never read has no cursor and no day; an address we do not follow has nothing at all.
    await x(`INSERT INTO builder_tracked (id, address, name) VALUES (99, '0x${'9'.repeat(40)}', NULL)`);
    expect(await repo.readBuilderDays({ address: `0x${'9'.repeat(40)}`, ...days, timeoutMs: 2_000 })).toMatchObject({ tracked: true, cursor: null, firstDay: null, rows: [] });
    await x('DELETE FROM builder_tracked WHERE id = 99');
    expect(await repo.readBuilderDays({ address: `0x${'8'.repeat(40)}`, ...days, timeoutMs: 2_000 }, HISTORY_AT)).toEqual({ readAt: HISTORY_AT, tracked: false, cursor: null, firstDay: null, rows: [], all: [], months: [], monthDays: [] });
  });

  it('reads an empty table as no first day and no row, not an error', async () => {
    await x('TRUNCATE builder_daily');
    const got = await repo.readHistory({ ...base, rangeDays: 30 }, HISTORY_AT);
    expect(got).toMatchObject({ firstDay: null, start: null, days: [], largest: [], cells: [], rates: { largest: [], cells: [] }, tracked: 15 });
  });
});
