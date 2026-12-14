/**
 * The repair of the rows stored in the future: the function on a fake database (what it plans,
 * what it writes, its limits), and the start-up wrapper (switch, never throws). The SQL itself
 * runs on a real Postgres in tests/db/liquidation-future-repair.dbtest.ts.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {} }));

import {
  futureRepairEnabled,
  repairFutureLiquidations,
  runStartupFutureRepair,
  type FutureRepairDb,
} from '../../../src/services/liquidations/liquidations.future-repair.service';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';

/** The four rows measured on production on 2026-12-06: tid 3 is ZEC, 5 times too far ahead. */
const ZEC = { tid: BigInt(3), coin: 'ZEC', time_ms: BigInt(8_907_448_856_970), mark_px: 2446.1, fill_px_vwap: 491.65, ingested_at_ms: Date.parse('2026-06-15T02:16:13Z'), raw_time: '2026-06-15T02:16:11' };
const ARM = { tid: BigInt(4), coin: 'xyz:ARM', time_ms: BigInt(5_344_447_327_464), mark_px: 1219.98, fill_px_vwap: 407.93, ingested_at_ms: Date.parse('2026-06-15T00:14:04Z'), raw_time: '2026-06-15T00:14:02' };
/** Dated a few days ahead of its ingestion with no multiple that explains it. */
const ODD = { tid: BigInt(9), coin: 'BTC', time_ms: BigInt(1_800_000_000_000), mark_px: 100, fill_px_vwap: 100, ingested_at_ms: Date.parse('2026-12-01T00:00:00Z'), raw_time: null };

type Row = typeof ZEC;
interface Fake {
  db: FutureRepairDb;
  queries: unknown[];
  writes: Array<{ timeMs: bigint; markPx: number; tid: bigint; oldTimeMs: bigint }>;
}

/** `$executeRaw` answers `changed` rows as already changed by another writer (0 rows written). */
function fakeDb(rows: Row[], changed: bigint[] = []): Fake {
  const fake: Fake = { queries: [], writes: [], db: undefined as unknown as FutureRepairDb };
  fake.db = {
    $queryRaw: jest.fn(async (query: unknown) => {
      fake.queries.push(query);
      return rows;
    }),
    $executeRaw: jest.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      const [timeMs, , markPx, tid, oldTimeMs] = values as [bigint, number, number, bigint, bigint];
      if (changed.includes(tid)) return 0;
      fake.writes.push({ timeMs, markPx, tid, oldTimeMs });
      return 1;
    }),
  } as unknown as FutureRepairDb;
  return fake;
}

describe('repairFutureLiquidations', () => {
  it('writes the time and the mark price the rule gives, naming the time it read', async () => {
    const { db, writes } = fakeDb([ZEC, ARM]);
    const report = await repairFutureLiquidations(db, { apply: true });
    expect(report).toMatchObject({ examined: 2, repaired: 2, untouched: 0, changed: 0, truncated: false });
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatchObject({ tid: ZEC.tid, oldTimeMs: ZEC.time_ms, timeMs: BigInt(1_781_489_771_394) });
    expect(writes[0].markPx).toBeCloseTo(489.22, 6);
    expect(report.rows[0]).toMatchObject({ outcome: 'repaired', multiple: 5, decidedBy: 'iso-time' });
  });

  it('writes nothing in a dry run and says what it would do', async () => {
    const { db, writes } = fakeDb([ZEC]);
    const report = await repairFutureLiquidations(db, { apply: false });
    expect(writes).toEqual([]);
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(report).toMatchObject({ examined: 1, repaired: 1 });
    expect(report.rows[0].outcome).toBe('would-repair');
  });

  it('leaves a row no multiple explains as it is, counted and with its reason', async () => {
    const { db, writes } = fakeDb([ODD, ZEC]);
    const report = await repairFutureLiquidations(db, { apply: true });
    expect(writes.map((write) => write.tid)).toEqual([ZEC.tid]);
    expect(report).toMatchObject({ examined: 2, repaired: 1, untouched: 1 });
    expect(report.rows.find((row) => row.outcome === 'untouched')?.reason).toMatch(/ambiguous|no multiple/);
  });

  it('skips a row another writer changed between the read and the write', async () => {
    const { db } = fakeDb([ZEC, ARM], [ZEC.tid]);
    const report = await repairFutureLiquidations(db, { apply: true });
    expect(report).toMatchObject({ examined: 2, repaired: 1, changed: 1 });
    expect(report.rows[0].outcome).toBe('changed');
  });

  it('is bounded: it examines at most `maxRows` and says it stopped short', async () => {
    const { db, writes } = fakeDb([ZEC, ARM, ODD]);
    const report = await repairFutureLiquidations(db, { apply: true, maxRows: 2 });
    expect(report).toMatchObject({ examined: 2, repaired: 2, truncated: true });
    expect(writes).toHaveLength(2);
  });

  it('is bounded in time: past its budget it writes no further row', async () => {
    const { db, writes } = fakeDb([ZEC, ARM]);
    let now = 0;
    const clock = (): number => (now += 10);
    const report = await repairFutureLiquidations(db, { apply: true, budgetMs: 15, clock });
    expect(writes).toHaveLength(1);
    expect(report).toMatchObject({ examined: 1, truncated: true });
  });

  it('has nothing to do on a table without a row in the future', async () => {
    const { db, writes } = fakeDb([]);
    expect(await repairFutureLiquidations(db, { apply: true })).toMatchObject({ examined: 0, repaired: 0, truncated: false });
    expect(writes).toEqual([]);
  });
});

describe('runStartupFutureRepair', () => {
  afterEach(() => {
    delete process.env.LIQUIDATIONS_FUTURE_REPAIR_ENABLED;
    jest.clearAllMocks();
  });

  it('is on unless the switch says false', () => {
    expect(futureRepairEnabled()).toBe(true);
    process.env.LIQUIDATIONS_FUTURE_REPAIR_ENABLED = 'true';
    expect(futureRepairEnabled()).toBe(true);
    process.env.LIQUIDATIONS_FUTURE_REPAIR_ENABLED = ' False ';
    expect(futureRepairEnabled()).toBe(false);
  });

  it('repairs and logs the counts', async () => {
    const { db, writes } = fakeDb([ZEC, ODD]);
    const report = await runStartupFutureRepair(db);
    expect(report).toMatchObject({ repaired: 1, untouched: 1 });
    expect(writes).toHaveLength(1);
    expect(logDeduplicator.info).toHaveBeenCalledWith('Liquidations future-date repair done', expect.objectContaining({ examined: 2, repaired: 1, untouched: 1, truncated: false }));
  });

  it('touches nothing when switched off', async () => {
    process.env.LIQUIDATIONS_FUTURE_REPAIR_ENABLED = 'false';
    const { db } = fakeDb([ZEC]);
    expect(await runStartupFutureRepair(db)).toBeNull();
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it('logs a failure and returns, never throws', async () => {
    const db = { $queryRaw: jest.fn().mockRejectedValue(new Error('connection refused')), $executeRaw: jest.fn() } as unknown as FutureRepairDb;
    await expect(runStartupFutureRepair(db)).resolves.toBeNull();
    expect(logDeduplicator.error).toHaveBeenCalledWith(expect.stringContaining('repair failed'), { error: 'connection refused' });
  });
});
