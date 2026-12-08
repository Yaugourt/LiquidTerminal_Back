/**
 * The data indexer's REST list returns two rows under one tid for most liquidations (a priced
 * row and a liquidator-only row, either first), and raw_liquidations has a unique tid. These
 * tests run the write on a real Postgres: the priced row must win whatever the arrival order,
 * a stored priced row must never change, and a backfill pass over a damaged period must go on.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/utils/logger', () => ({ rawLogger: { info: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../../src/core/redis.service', () => ({ redisService: { getClient: () => ({}) } }));

// The repositories index builds every repository, Core and Content databases included. The
// backfill only needs the historical one, here the real one on the test database.
jest.mock('../../src/repositories', () => {
  const { PrismaHistoricalLiquidationRepository: Historical } = jest.requireActual(
    '../../src/repositories/prisma/prisma.historical.repository'
  );
  return { historicalLiquidationRepository: new Historical() };
});

const mockGetLiquidations = jest.fn();
jest.mock('../../src/clients/hypedexer/rest/liquidations/liquidations.client', () => ({
  HLIndexerLiquidationsClient: { getInstance: () => ({ getLiquidations: mockGetLiquidations }) },
}));

import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaHistoricalLiquidationRepository } from '../../src/repositories/prisma/prisma.historical.repository';
import { LiquidationsBackfillService } from '../../src/services/liquidations/liquidations.backfill.service';
import type { RawLiquidationCreateInput } from '../../src/types/historical.types';
import type { Liquidation } from '../../src/types/liquidations.types';
import { disconnect, q, x } from './helpers';

const repo = new PrismaHistoricalLiquidationRepository();

const TIME_MS = 1_796_700_482_855;

/** A row as the writers hand it to the repository: priced (Long, 1,000 dollars) or liquidator-only. */
function input(tid: number, kind: 'priced' | 'empty', notional = 1000): RawLiquidationCreateInput {
  const priced = kind === 'priced';
  return {
    tid: BigInt(tid),
    time: new Date(TIME_MS),
    timeMs: BigInt(TIME_MS),
    coin: 'BTC',
    hash: `0x${tid.toString(16)}`,
    liquidatedUser: '0xabc',
    sizeTotal: priced ? 1 : 0,
    notionalTotal: priced ? notional : 0,
    fillPxVwap: 10,
    markPx: 10,
    method: 'market',
    feeTotalLiquidated: 0,
    liquidators: [priced ? '0xliquidator-a' : '0xliquidator-b'],
    liquidatorCount: 1,
    liqDir: priced ? 'Long' : null,
    rawData: { tid, kind },
  };
}

interface Stored {
  tid: string;
  notional_total: number;
  liq_dir: string | null;
  liquidators: string[];
  time_ok: boolean;
}
const stored = (): Promise<Stored[]> =>
  q<Stored>(`SELECT tid::text, notional_total, liq_dir, liquidators,
                    (extract(epoch FROM time) * 1000)::bigint = time_ms AS time_ok
             FROM raw_liquidations ORDER BY tid`);

beforeEach(() => x('TRUNCATE raw_liquidations, ingestion_state'));
afterAll(async () => {
  await x('TRUNCATE raw_liquidations, ingestion_state');
  await disconnect();
});

describe('writeBatch', () => {
  it('writes the priced row when the empty row of the pair comes first in the batch', async () => {
    const result = await repo.writeBatch([input(1, 'empty'), input(1, 'priced')]);
    expect(result).toEqual({ inserted: 1, replaced: 0, skipped: 0, distinctTids: 1 });
    expect(await stored()).toEqual([
      { tid: '1', notional_total: 1000, liq_dir: 'Long', liquidators: ['0xliquidator-a'], time_ok: true },
    ]);
  });

  it('replaces a stored empty row by a priced row of a later batch, in place', async () => {
    await repo.writeBatch([input(1, 'empty')]);
    const [{ id }] = await q<{ id: string }>('SELECT id::text FROM raw_liquidations');

    const result = await repo.writeBatch([input(1, 'priced')]);
    expect(result).toEqual({ inserted: 0, replaced: 1, skipped: 0, distinctTids: 1 });
    expect(await stored()).toEqual([
      { tid: '1', notional_total: 1000, liq_dir: 'Long', liquidators: ['0xliquidator-a'], time_ok: true },
    ]);
    expect(await q('SELECT id::text FROM raw_liquidations')).toEqual([{ id }]);
  });

  it('keeps a stored priced row when an empty row of the same tid arrives', async () => {
    await repo.writeBatch([input(1, 'priced')]);
    const result = await repo.writeBatch([input(1, 'empty')]);
    expect(result).toEqual({ inserted: 0, replaced: 0, skipped: 1, distinctTids: 1 });
    expect((await stored())[0]).toMatchObject({ notional_total: 1000, liq_dir: 'Long' });
  });

  it('keeps the first priced row when another priced row of the same tid arrives', async () => {
    await repo.writeBatch([input(1, 'priced', 1000)]);
    const result = await repo.writeBatch([input(1, 'priced', 2500)]);
    expect(result).toEqual({ inserted: 0, replaced: 0, skipped: 1, distinctTids: 1 });
    expect((await stored())[0]).toMatchObject({ notional_total: 1000 });
  });

  it('keeps the first priced row of a batch that holds two of them', async () => {
    await repo.writeBatch([input(1, 'empty'), input(1, 'priced', 1000), input(1, 'priced', 2500)]);
    expect((await stored())[0]).toMatchObject({ notional_total: 1000 });
  });

  it('keeps a stored empty row when another empty row arrives', async () => {
    await repo.writeBatch([input(1, 'empty')]);
    expect(await repo.writeBatch([input(1, 'empty')])).toEqual({ inserted: 0, replaced: 0, skipped: 1, distinctTids: 1 });
  });

  it('treats a row with a notional and no side as priced', async () => {
    await repo.writeBatch([input(1, 'empty')]);
    await repo.writeBatch([{ ...input(1, 'priced'), liqDir: null }]);
    expect((await stored())[0]).toMatchObject({ notional_total: 1000, liq_dir: null });
  });

  it('counts a mixed batch on distinct tids, in one write', async () => {
    await repo.writeBatch([input(1, 'priced'), input(2, 'empty'), input(3, 'empty')]);
    const result = await repo.writeBatch([
      input(1, 'empty'), input(1, 'priced'), // stored priced: skipped
      input(2, 'priced'), input(2, 'empty'), // stored empty, priced arrives: replaced
      input(3, 'empty'), // stored empty, empty arrives: skipped
      input(4, 'priced'), input(4, 'empty'), // new: inserted
    ]);
    expect(result).toEqual({ inserted: 1, replaced: 1, skipped: 2, distinctTids: 4 });
  });

  it('is idempotent: the same batches replayed change nothing', async () => {
    const batches = [
      [input(1, 'empty'), input(1, 'priced'), input(2, 'priced'), input(2, 'empty'), input(3, 'empty')],
      [input(3, 'priced'), input(4, 'empty')],
    ];
    for (const batch of batches) await repo.writeBatch(batch);
    const digest = (): Promise<unknown[]> =>
      q(`SELECT id::text, tid::text, notional_total, liq_dir, md5(raw_data::text) AS raw, ingested_at FROM raw_liquidations ORDER BY tid`);
    const before = await digest();

    for (const batch of batches) {
      const result = await repo.writeBatch(batch);
      expect(result.inserted).toBe(0);
      expect(result.replaced).toBe(0);
      expect(result.skipped).toBe(result.distinctTids);
    }
    expect(await digest()).toEqual(before);
  });

  it('writes more distinct tids than one statement holds', async () => {
    const rows = Array.from({ length: 1234 }, (_, i) => input(i + 1, i % 2 === 0 ? 'priced' : 'empty'));
    expect(await repo.writeBatch(rows)).toEqual({ inserted: 1234, replaced: 0, skipped: 0, distinctTids: 1234 });
    expect(await q('SELECT count(*)::int AS n FROM raw_liquidations')).toEqual([{ n: 1234 }]);
  });
});

interface FixtureRow {
  time: string;
  time_ms: number;
  coin: string;
  hash: string;
  liquidated_user: string;
  size_total: number;
  notional_total: number;
  fill_px_vwap: number | null;
  mark_px: number;
  method: string;
  fee_total_liquidated: number;
  liquidators: string[];
  liquidator_count: number;
  liq_dir: 'Long' | 'Short' | null;
  tid: number;
}
const { pages } = JSON.parse(
  readFileSync(join(__dirname, '../fixtures/liquidations/provider-pages-trimmed.json'), 'utf8')
) as { pages: FixtureRow[][] };

const isPriced = (r: FixtureRow): boolean => r.notional_total > 0 || r.liq_dir !== null;
const distinctTids = (rows: FixtureRow[]): Set<number> => new Set(rows.map((r) => r.tid));
const pricedTids = (rows: FixtureRow[]): Set<number> => new Set(rows.filter(isPriced).map((r) => r.tid));

/** The provider's pages as the REST client returns them: one page per call, then nothing. */
function serve(served: FixtureRow[][]): void {
  mockGetLiquidations.mockReset();
  served.forEach((data, i) => {
    mockGetLiquidations.mockResolvedValueOnce({
      success: true,
      data: data as unknown as Liquidation[],
      has_more: true,
      next_cursor: `cursor-${i + 1}`,
    });
  });
  mockGetLiquidations.mockResolvedValue({ success: true, data: [], has_more: false });
}

const pricedRows = (): Promise<{ n: number }[]> =>
  q('SELECT count(*)::int AS n FROM raw_liquidations WHERE liq_dir IS NOT NULL OR notional_total > 0');

describe('a replay of real provider pages through the backfill', () => {
  const allRows = pages.flat();
  const backfill = LiquidationsBackfillService.getInstance();

  it('fixture sanity: pairs in both orders, under 300 rows', () => {
    expect(allRows.length).toBeLessThanOrEqual(300);
    const byTid = new Map<number, FixtureRow[]>();
    for (const r of allRows) byTid.set(r.tid, [...(byTid.get(r.tid) ?? []), r]);
    const pairs = [...byTid.values()].filter((l) => l.length === 2);
    expect(pairs.some((l) => !isPriced(l[0]) && isPriced(l[1]))).toBe(true);
    expect(pairs.some((l) => isPriced(l[0]) && !isPriced(l[1]))).toBe(true);
  });

  it('stores as many priced rows as the pages hold distinct tids with a priced row', async () => {
    serve(pages);
    await backfill.start();

    expect(backfill.getStats()).toMatchObject({ status: 'completed', pagesLoaded: pages.length });
    expect(await pricedRows()).toEqual([{ n: pricedTids(allRows).size }]);
    expect(await q('SELECT count(*)::int AS n FROM raw_liquidations')).toEqual([{ n: distinctTids(allRows).size }]);
    expect(backfill.getStats().totalInserted).toBe(distinctTids(allRows).size);
  });

  it('a replay of the same pages is idempotent and stops as caught up', async () => {
    serve(pages);
    await backfill.start();
    const before = await q('SELECT tid::text, notional_total, liq_dir FROM raw_liquidations ORDER BY tid');

    serve(pages);
    await backfill.start();
    expect(await q('SELECT tid::text, notional_total, liq_dir FROM raw_liquidations ORDER BY tid')).toEqual(before);
    expect(backfill.getStats()).toMatchObject({ totalInserted: 0, totalReplaced: 0, pagesLoaded: 2 });
  });

  it('repairs a period damaged by the old first-row-wins write, and does not stop early on it', async () => {
    // What the old write left: the first row of every tid, in page order, empty ones included.
    const firstRows = new Map<number, FixtureRow>();
    for (const r of allRows) if (!firstRows.has(r.tid)) firstRows.set(r.tid, r);
    for (const r of firstRows.values()) {
      await repo.writeBatch([
        { ...input(r.tid, isPriced(r) ? 'priced' : 'empty', r.notional_total), liqDir: r.liq_dir, rawData: { damaged: true } },
      ]);
    }
    const damagedPriced = (await pricedRows())[0].n;
    expect(damagedPriced).toBeLessThan(pricedTids(allRows).size);

    serve(pages);
    await backfill.start();

    const stats = backfill.getStats();
    expect(stats.pagesLoaded).toBe(pages.length); // the old ratio (rows already stored) would have stopped at page 2
    expect(stats.totalInserted).toBe(0);
    expect(stats.totalReplaced).toBe(pricedTids(allRows).size - damagedPriced);
    expect(await pricedRows()).toEqual([{ n: pricedTids(allRows).size }]);
  });
});
