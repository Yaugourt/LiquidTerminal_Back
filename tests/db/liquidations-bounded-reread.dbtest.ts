/**
 * The bounded re-read on a real Postgres: a table that misses a period and holds rows damaged by
 * the old first-row-wins write is repaired by an apply pass fed with real provider rows; a dry
 * run reports the same counts and changes nothing; a second apply inserts and replaces nothing.
 * The provider is a fake client serving the saved pages; the repository, the statement and the
 * dry run's reads are the real ones.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaHistoricalLiquidationRepository } from '../../src/repositories/prisma/prisma.historical.repository';
import {
  LiquidationRereadDependencies,
  LiquidationRereadService,
} from '../../src/services/liquidations/liquidations.reread.service';
import type { RawLiquidationCreateInput, RawLiquidationWriteResult } from '../../src/types/historical.types';
import type { Liquidation, LiquidationResponse } from '../../src/types/liquidations.types';
import { toRawLiquidationInput } from '../../src/utils/liquidation-input';
import { disconnect, q, x } from './helpers';

const repo = new PrismaHistoricalLiquidationRepository();

const { pages } = JSON.parse(
  readFileSync(join(__dirname, '../fixtures/liquidations/provider-pages-trimmed.json'), 'utf8')
) as { pages: Liquidation[][] };
const allRows = pages.flat();
const isPriced = (r: Liquidation): boolean => r.notional_total > 0 || r.liq_dir !== null;
const distinctTids = (rows: Liquidation[]): number => new Set(rows.map((r) => r.tid)).size;
const pricedTids = (rows: Liquidation[]): number => new Set(rows.filter(isPriced).map((r) => r.tid)).size;

/** A window that holds every fixture row. */
const FROM = new Date(Math.min(...allRows.map((r) => r.time_ms)) - 1000);
const TO = new Date(Math.max(...allRows.map((r) => r.time_ms)) + 1000);

/** The provider's pages, one per call, the cursor naming the next one. */
function serve(served: Liquidation[][]): LiquidationRereadDependencies['client'] {
  const getLiquidationsPage = jest.fn(async (params: { cursor?: string }): Promise<LiquidationResponse> => {
    const index = params.cursor ? Number(params.cursor.replace('cursor-', '')) : 0;
    const last = index === served.length - 1;
    return {
      success: true,
      data: served[index] ?? [],
      has_more: !last,
      next_cursor: last ? null : `cursor-${index + 1}`,
    } as LiquidationResponse;
  });
  return { getLiquidationsPage } as unknown as LiquidationRereadDependencies['client'];
}

function serviceFor(served: Liquidation[][]): LiquidationRereadService {
  return new LiquidationRereadService({ client: serve(served), repository: repo, sleep: async () => undefined });
}

const digest = (): Promise<unknown[]> =>
  q(`SELECT id::text, tid::text, time_ms::text, notional_total, liq_dir, liquidators,
            md5(raw_data::text) AS raw, ingested_at::text
     FROM raw_liquidations ORDER BY tid`);
const pricedRows = async (): Promise<number> =>
  (await q<{ n: number }>('SELECT count(*)::int AS n FROM raw_liquidations WHERE liq_dir IS NOT NULL OR notional_total > 0'))[0].n;
const total = async (): Promise<number> =>
  (await q<{ n: number }>('SELECT count(*)::int AS n FROM raw_liquidations'))[0].n;

beforeEach(() => x('TRUNCATE raw_liquidations, ingestion_state'));
afterAll(async () => {
  await x('TRUNCATE raw_liquidations, ingestion_state');
  await disconnect();
});

/**
 * What an outage and the old write left: nothing stored for the first page's period (the live
 * feed was down), the second page's rows as the old first-row-wins write stored them (an empty row
 * wherever the empty row of a pair came first), the third page stored right.
 */
async function seedGapAndDamage(): Promise<{ damagedPriced: number }> {
  const firstRows = new Map<number, Liquidation>();
  for (const r of pages[1]) if (!firstRows.has(r.tid)) firstRows.set(r.tid, r);
  for (const r of firstRows.values()) await repo.writeBatch([toRawLiquidationInput(r)]);
  await repo.writeBatch(pages[2].map(toRawLiquidationInput));
  return { damagedPriced: await pricedRows() };
}

describe('the fixture', () => {
  it('has pairs in both orders and tids that appear on one page only', () => {
    expect(allRows.length).toBeLessThanOrEqual(300);
    const first = new Map<number, Liquidation[]>();
    for (const r of allRows) first.set(r.tid, [...(first.get(r.tid) ?? []), r]);
    const pairs = [...first.values()].filter((l) => l.length === 2);
    expect(pairs.some((l) => !isPriced(l[0]) && isPriced(l[1]))).toBe(true);
    expect(pairs.some((l) => isPriced(l[0]) && !isPriced(l[1]))).toBe(true);
  });
});

describe('a re-read of a window on a damaged table', () => {
  it('repairs the gap and the damaged rows, and leaves the intact rows as they were', async () => {
    const { damagedPriced } = await seedGapAndDamage();
    const intactBefore = await q<{ tid: string; ingested_at: string }>(
      `SELECT tid::text, ingested_at::text FROM raw_liquidations WHERE tid = ANY($1::bigint[])`,
      [...new Set(pages[2].map((r) => r.tid))].map(String)
    );
    expect(damagedPriced).toBeLessThan(pricedTids(pages[1]) + pricedTids(pages[2]));

    const summary = await serviceFor(pages).rereadWindow({ from: FROM, to: TO, apply: true });

    expect(summary).toMatchObject({
      mode: 'apply',
      pagesRead: pages.length,
      rowsRead: allRows.length,
      stopReason: 'window_read',
      endedAtWindowEnd: true,
      distinctTids: distinctTids(allRows),
    });
    // One distinct tid per row stored, and every tid that has a priced row ends priced.
    expect(await total()).toBe(distinctTids(allRows));
    expect(await pricedRows()).toBe(pricedTids(allRows));
    expect(summary.inserted).toBe(distinctTids(pages[0]));
    expect(summary.replaced).toBe(pricedTids(allRows) - damagedPriced - pricedTids(pages[0]));
    expect(summary.inserted + summary.replaced + summary.skipped).toBe(
      pages.reduce((n, p) => n + distinctTids(p), 0)
    );

    const intactAfter = await q<{ tid: string; ingested_at: string }>(
      `SELECT tid::text, ingested_at::text FROM raw_liquidations WHERE tid = ANY($1::bigint[])`,
      [...new Set(pages[2].map((r) => r.tid))].map(String)
    );
    expect(intactAfter).toEqual(intactBefore);
  });

  it('a dry run reports the counts of the apply and changes nothing', async () => {
    await seedGapAndDamage();
    const before = await digest();

    const dry = await serviceFor(pages).rereadWindow({ from: FROM, to: TO });
    expect(dry.mode).toBe('dry-run');
    expect(await digest()).toEqual(before);

    const applied = await serviceFor(pages).rereadWindow({ from: FROM, to: TO, apply: true });
    const comparable = ({ mode: _mode, ...rest }: typeof dry): Omit<typeof dry, 'mode'> => rest;
    expect(comparable(dry)).toEqual(comparable(applied));
    expect(dry.inserted).toBeGreaterThan(0);
    expect(dry.replaced).toBeGreaterThan(0);
  });

  it('a second apply inserts and replaces nothing, and changes nothing', async () => {
    await seedGapAndDamage();
    await serviceFor(pages).rereadWindow({ from: FROM, to: TO, apply: true });
    const before = await digest();

    const again = await serviceFor(pages).rereadWindow({ from: FROM, to: TO, apply: true });
    expect(again).toMatchObject({ inserted: 0, replaced: 0, stopReason: 'window_read' });
    expect(again.skipped).toBe(pages.reduce((n, p) => n + distinctTids(p), 0));
    expect(await digest()).toEqual(before);

    const dryAgain = await serviceFor(pages).rereadWindow({ from: FROM, to: TO });
    expect(dryAgain).toMatchObject({ inserted: 0, replaced: 0, skipped: again.skipped });
  });

  it('does not write what lies outside the window', async () => {
    const middle = pages[1];
    const from = new Date(Math.min(...middle.map((r) => r.time_ms)));
    const to = new Date(Math.max(...middle.map((r) => r.time_ms)));
    const summary = await serviceFor(pages).rereadWindow({ from, to, apply: true });
    const inside = allRows.filter((r) => r.time_ms >= from.getTime() && r.time_ms <= to.getTime());
    expect(await total()).toBe(distinctTids(inside));
    expect(summary.rowsOutsideWindow).toBe(allRows.length - inside.length);
  });
});

describe('a pair cut by a page boundary', () => {
  const T = 1_796_700_000_000;
  const row = (tid: number, priced: boolean): Liquidation => ({
    time: new Date(T).toISOString(), time_ms: T - tid, coin: 'BTC', hash: `0x${tid}`, liquidated_user: '0xabc',
    size_total: priced ? 1 : 0, notional_total: priced ? 500 : 0, fill_px_vwap: 10, mark_px: 10, method: 'market',
    fee_total_liquidated: 0, liquidators: ['0xl'], liquidator_count: 1, liq_dir: priced ? 'Long' : null, tid,
  });
  const window = { from: new Date(T - 100_000), to: new Date(T + 1000) };
  // Tid 1: the empty row ends page one, its priced twin starts page two. Tid 2: the other way round.
  const cut = [[row(3, true), row(1, false), row(2, true)], [row(1, true), row(2, false), row(4, false)]];

  it('counts as an apply does: inserted on the first page, replaced or skipped on the second', async () => {
    const dry = await serviceFor(cut).rereadWindow(window);
    expect(dry).toMatchObject({ inserted: 4, replaced: 1, skipped: 1, distinctTids: 4 });
    expect(await total()).toBe(0);

    const applied = await serviceFor(cut).rereadWindow({ ...window, apply: true });
    expect(applied).toMatchObject({ inserted: 4, replaced: 1, skipped: 1, distinctTids: 4 });
    expect(await pricedRows()).toBe(3);
  });
});

describe('previewBatch against writeBatch', () => {
  const rowOf = (tid: number, kind: 'priced' | 'empty'): RawLiquidationCreateInput => ({
    ...toRawLiquidationInput({
      time: '2026-12-08T03:00:00', time_ms: 1_796_698_800_000, coin: 'ETH', hash: `0x${tid}`, liquidated_user: '0xabc',
      size_total: kind === 'priced' ? 1 : 0, notional_total: kind === 'priced' ? 700 : 0, fill_px_vwap: 5, mark_px: 5,
      method: 'market', fee_total_liquidated: 0, liquidators: ['0xl'], liquidator_count: 1,
      liq_dir: kind === 'priced' ? 'Long' : null, tid,
    }),
  });

  it('gives the same counts on a table with every combination, batch after batch', async () => {
    // Stored: 1 priced, 2 empty, 3 empty; 4 to 6 absent.
    await repo.writeBatch([rowOf(1, 'priced'), rowOf(2, 'empty'), rowOf(3, 'empty')]);
    const batches = [
      [rowOf(1, 'empty'), rowOf(2, 'priced'), rowOf(3, 'empty'), rowOf(4, 'empty'), rowOf(5, 'priced'), rowOf(5, 'empty')],
      [rowOf(4, 'priced'), rowOf(5, 'priced'), rowOf(6, 'empty'), rowOf(6, 'priced'), rowOf(1, 'priced')],
      [rowOf(6, 'empty'), rowOf(2, 'priced'), rowOf(3, 'priced')],
    ];
    const before = await digest();
    const carried = new Map<bigint, boolean>();
    const previewed: RawLiquidationWriteResult[] = [];
    for (const batch of batches) previewed.push(await repo.previewBatch(batch, carried));
    expect(await digest()).toEqual(before);

    const written: RawLiquidationWriteResult[] = [];
    for (const batch of batches) written.push(await repo.writeBatch(batch));
    expect(previewed).toEqual(written);
    expect(written.reduce((n, r) => n + r.replaced, 0)).toBeGreaterThan(0);
    expect(written.reduce((n, r) => n + r.inserted, 0)).toBeGreaterThan(0);
  });

  it('reads more tids than one statement holds', async () => {
    const batch = Array.from({ length: 1234 }, (_, i) => rowOf(i + 1, i % 2 === 0 ? 'priced' : 'empty'));
    expect(await repo.previewBatch(batch, new Map())).toEqual({ inserted: 1234, replaced: 0, skipped: 0, distinctTids: 1234 });
    await repo.writeBatch(batch);
    expect(await repo.previewBatch(batch, new Map())).toEqual({ inserted: 0, replaced: 0, skipped: 1234, distinctTids: 1234 });
  });
});
