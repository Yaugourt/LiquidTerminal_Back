/**
 * The repair of the rows stored in the future, on a real Postgres: the candidate statement reads
 * only rows dated after now and a day after their ingestion, the write names the time it read,
 * a repaired row comes back into the windows and the `quality` count, a row nothing explains
 * stays out and stays counted, and a second run does nothing.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prismaHistorical } from '../../src/core/prisma.historical.service';
import { PrismaHistoricalLiquidationRepository } from '../../src/repositories/prisma/prisma.historical.repository';
import { PerpsLiquidationsRepository } from '../../src/repositories/prisma/perps-liquidations.repository';
import { repairFutureLiquidations, runStartupFutureRepair } from '../../src/services/liquidations/liquidations.future-repair.service';
import { A, H, disconnect, q, x } from './helpers';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

interface Inserted {
  tid: number;
  timeMs: number;
  ingestedAtMs: number;
  markPx: number;
  fillPx: number;
  /** The provider's ISO time, as stored in raw_data. */
  isoTime: string | null;
}

async function insert(row: Inserted): Promise<void> {
  const raw = row.isoTime === null ? '{}' : JSON.stringify({ time: row.isoTime });
  await x(
    `INSERT INTO raw_liquidations
       (tid, time, time_ms, coin, hash, liquidated_user, size_total, notional_total, fill_px_vwap, mark_px,
        method, fee_total_liquidated, liquidators, liquidator_count, liq_dir, raw_data, ingested_at)
     VALUES ($1, to_timestamp($2 / 1000.0), $2, 'ZEC', $3, $4, 1, 1000, $5, $6, 'market', 0, '{}', 1, 'Long', $7::jsonb,
             to_timestamp($8 / 1000.0))`,
    row.tid,
    row.timeMs,
    H(row.tid),
    A(row.tid),
    row.fillPx,
    row.markPx,
    raw,
    row.ingestedAtMs
  );
}

const state = async (tid: number): Promise<{ time_ms: string; mark_px: number; epoch_ms: number }> =>
  (await q<{ time_ms: string; mark_px: number; epoch_ms: number }>(
    `SELECT time_ms::text, mark_px, (extract(epoch FROM time) * 1000)::float8 AS epoch_ms FROM raw_liquidations WHERE tid = $1`,
    tid
  ))[0];

const reads = new PerpsLiquidationsRepository();
const windows = new PrismaHistoricalLiquidationRepository();

/**
 * The clock every test runs at, the rows and the windows the code reads included. It stands on the last millisecond of a second,
 * where a row is the furthest from its ISO time, which the provider cuts to the second: the rule still has to see that they agree.
 */
const now = Date.parse('2026-12-14T12:00:00.999Z');
const realMs = now - 3 * DAY_MS;

beforeAll(() => {
  // The date only: the database driver keeps its timers.
  jest.useFakeTimers({
    doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    now,
  });
});

beforeEach(async () => {
  await x('TRUNCATE raw_liquidations');
  // tid 1: a normal row of today.
  await insert({ tid: 1, timeMs: now - HOUR_MS / 2, ingestedAtMs: now - HOUR_MS / 2, markPx: 490, fillPx: 490, isoTime: null });
  // tid 2: time and mark price multiplied by 5, ingested on its real day, with its ISO time, cut to the second as the provider sends it.
  await insert({ tid: 2, timeMs: realMs * 5, ingestedAtMs: realMs + 2_000, markPx: 2450, fillPx: 490, isoTime: new Date(realMs).toISOString().slice(0, 19) });
  // tid 3: dated years ahead with no multiple that explains it (no ISO time, and even a tenth of it is after its ingestion): stays as it is.
  await insert({ tid: 3, timeMs: 1_800_000_000_000 * 10, ingestedAtMs: now - HOUR_MS, markPx: 100, fillPx: 100, isoTime: null });
  // tid 4: dated a few hours ahead of its ingestion: not a multiplied row, not read at all (within a day).
  await insert({ tid: 4, timeMs: now + 4 * HOUR_MS, ingestedAtMs: now - HOUR_MS, markPx: 490, fillPx: 490, isoTime: null });
});

afterAll(async () => {
  jest.useRealTimers();
  await x('TRUNCATE raw_liquidations');
  await disconnect();
});

describe('repairFutureLiquidations on raw_liquidations', () => {
  it('reads only the rows dated after now and a day after their ingestion, and repairs those a rule explains', async () => {
    const report = await repairFutureLiquidations(prismaHistorical, { apply: true, now: new Date(now) });
    expect(report).toMatchObject({ examined: 2, repaired: 1, untouched: 1, changed: 0, truncated: false });
    expect(report.rows.find((row) => row.outcome === 'untouched')?.tid).toBe(3);

    const fixed = await state(2);
    expect(Number(fixed.time_ms)).toBe(realMs);
    expect(fixed.epoch_ms).toBe(realMs);
    expect(fixed.mark_px).toBeCloseTo(490, 6);
    // The rows it did not repair are as they were.
    expect(Number((await state(3)).time_ms)).toBe(1_800_000_000_000 * 10);
    expect(Number((await state(4)).time_ms)).toBe(now + 4 * HOUR_MS);
    expect(Number((await state(1)).time_ms)).toBeLessThan(now);
  });

  it('writes nothing in a dry run', async () => {
    const report = await repairFutureLiquidations(prismaHistorical, { apply: false, now: new Date(now) });
    expect(report).toMatchObject({ examined: 2, repaired: 1 });
    expect(Number((await state(2)).time_ms)).toBe(realMs * 5);
  });

  it('is idempotent: a second run finds only the row no rule explains', async () => {
    await repairFutureLiquidations(prismaHistorical, { apply: true, now: new Date(now) });
    const second = await repairFutureLiquidations(prismaHistorical, { apply: true, now: new Date(now) });
    expect(second).toMatchObject({ examined: 1, repaired: 0, untouched: 1 });
  });

  it('is bounded by its row limit', async () => {
    const report = await repairFutureLiquidations(prismaHistorical, { apply: true, now: new Date(now), maxRows: 1 });
    expect(report).toMatchObject({ examined: 1, truncated: true });
  });

  it('skips a row whose time changed between the read and the write', async () => {
    const db = {
      $queryRaw: async (query: never) => {
        const rows = await prismaHistorical.$queryRaw(query);
        // Another writer repairs the row after it was read.
        await x('UPDATE raw_liquidations SET time_ms = time_ms + 1 WHERE tid = 2');
        return rows;
      },
      $executeRaw: prismaHistorical.$executeRaw.bind(prismaHistorical),
    } as never;
    const report = await repairFutureLiquidations(db, { apply: true, now: new Date(now) });
    expect(report).toMatchObject({ repaired: 0, changed: 1, untouched: 1 });
  });
});

describe('what the Liquidations tab reads after the repair', () => {
  const hourBack = (): Date => new Date(now - 7 * DAY_MS);

  it('counts the repaired row in its real window and drops it from the future count, the other row stays counted', async () => {
    const before = await reads.readQuality(new Date(now));
    expect(before).toMatchObject({ futureRows: 3 });

    await runStartupFutureRepair(prismaHistorical);

    const after = await reads.readQuality(new Date(now));
    // tid 2 is back in the past; tid 3 (nothing explains it) and tid 4 (a few hours ahead) stay out and stay counted.
    expect(after.futureRows).toBe(2);
    const stats = await windows.getStats(hourBack());
    expect(stats.liquidationsCount).toBe(2);
  });
});
