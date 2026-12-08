/**
 * The bounded re-read: pagination to the end of the window, its hard bounds (pages, window,
 * retries, errors in a row), the refusal while another pass runs, and the arithmetic of its summary.
 * A fake client and a fake repository: no provider call, no database.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { LiquidationRereadRefusedError } from '../../../src/errors/liquidationReread.errors';
import {
  LiquidationRereadDependencies,
  LiquidationRereadService,
} from '../../../src/services/liquidations/liquidations.reread.service';
import type { RawLiquidationCreateInput } from '../../../src/types/historical.types';
import type { Liquidation, LiquidationResponse } from '../../../src/types/liquidations.types';
import { activeLiquidationPass, enterLiquidationPass } from '../../../src/utils/liquidation-pass-guard';
import {
  REREAD_MAX_PAGES,
  REREAD_MAX_WINDOW_MS,
  REREAD_PAGE_DELAY_MS,
  REREAD_RETRY_DELAY_MS,
} from '../../../src/utils/liquidation-reread';

const FROM = new Date('2026-12-08T02:00:00Z');
const TO = new Date('2026-12-08T09:00:00Z');
const MID = FROM.getTime() + 3 * 3600 * 1000;

function liq(tid: number, timeMs: number, priced = true): Liquidation {
  return {
    time: new Date(timeMs).toISOString(),
    time_ms: timeMs,
    coin: 'BTC',
    hash: `0x${tid.toString(16)}`,
    liquidated_user: '0xabc',
    size_total: priced ? 1 : 0,
    notional_total: priced ? 100 : 0,
    fill_px_vwap: 10,
    mark_px: 10,
    method: 'market',
    fee_total_liquidated: 0,
    liquidators: ['0xdef'],
    liquidator_count: 1,
    liq_dir: priced ? 'Long' : null,
    tid,
  };
}

function page(rows: Liquidation[], next: string | null, more = true): LiquidationResponse {
  return { success: true, data: rows, has_more: more, next_cursor: next } as LiquidationResponse;
}

/** Rows of a page: `count` priced rows from tid `first`, newest first from `startMs`. */
function rows(first: number, count: number, startMs = MID): Liquidation[] {
  return Array.from({ length: count }, (_, i) => liq(first + i, startMs - i * 1000));
}

interface Rig {
  service: LiquidationRereadService;
  getLiquidationsPage: jest.Mock;
  writeBatch: jest.Mock;
  previewBatch: jest.Mock;
  sleep: jest.Mock;
}

function rig(overrides: Partial<{ writeBatch: jest.Mock; previewBatch: jest.Mock }> = {}): Rig {
  const getLiquidationsPage = jest.fn();
  const sleep = jest.fn(async () => undefined);
  // The fake repository counts every distinct tid of a page as inserted.
  const count = (data: RawLiquidationCreateInput[]) => {
    const distinct = new Set(data.map((r) => r.tid)).size;
    return { inserted: distinct, replaced: 0, skipped: 0, distinctTids: distinct };
  };
  const writeBatch = overrides.writeBatch ?? jest.fn(async (data: RawLiquidationCreateInput[]) => count(data));
  const previewBatch = overrides.previewBatch ?? jest.fn(async (data: RawLiquidationCreateInput[]) => count(data));
  const deps: LiquidationRereadDependencies = {
    client: { getLiquidationsPage } as unknown as LiquidationRereadDependencies['client'],
    repository: { writeBatch, previewBatch },
    sleep,
  };
  return { service: new LiquidationRereadService(deps), getLiquidationsPage, writeBatch, previewBatch, sleep };
}

async function refusalCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(LiquidationRereadRefusedError);
    return (error as LiquidationRereadRefusedError).code;
  }
  throw new Error('not refused');
}

afterEach(() => {
  // No test may leave the process-wide guard taken for the next one.
  expect(activeLiquidationPass()).toBeNull();
});

describe('LiquidationRereadService pagination', () => {
  it('reads page after page with the cursor, to the end of the window', async () => {
    const r = rig();
    r.getLiquidationsPage
      .mockResolvedValueOnce(page(rows(1, 1000), 'c1'))
      .mockResolvedValueOnce(page(rows(2001, 1000, MID - 2_000_000), 'c2'))
      .mockResolvedValueOnce(page(rows(4001, 250, MID - 4_000_000), null, false));

    const summary = await r.service.rereadWindow({ from: FROM, to: TO, apply: true });

    expect(r.getLiquidationsPage).toHaveBeenCalledTimes(3);
    expect(r.getLiquidationsPage.mock.calls[0][0]).toEqual({
      start_time: FROM.toISOString(),
      end_time: TO.toISOString(),
      limit: 1000,
      order: 'DESC',
      cursor: undefined,
    });
    expect(r.getLiquidationsPage.mock.calls[1][0].cursor).toBe('c1');
    expect(r.getLiquidationsPage.mock.calls[2][0].cursor).toBe('c2');
    expect(r.writeBatch).toHaveBeenCalledTimes(3);
    expect(summary).toMatchObject({
      mode: 'apply',
      pagesRead: 3,
      rowsRead: 2250,
      distinctTids: 2250,
      inserted: 2250,
      stopReason: 'window_read',
      endedAtWindowEnd: true,
      providerErrors: 0,
      error: null,
      window: { from: FROM.toISOString(), to: TO.toISOString() },
    });
  });

  it('waits one second between pages, and not before the first', async () => {
    const r = rig();
    r.getLiquidationsPage
      .mockResolvedValueOnce(page(rows(1, 3), 'c1'))
      .mockResolvedValueOnce(page(rows(10, 3), 'c2'))
      .mockResolvedValueOnce(page([], null, false));
    await r.service.rereadWindow({ from: FROM, to: TO });
    expect(r.sleep.mock.calls.map((c) => c[0])).toEqual([REREAD_PAGE_DELAY_MS, REREAD_PAGE_DELAY_MS]);
    expect(REREAD_PAGE_DELAY_MS).toBeGreaterThanOrEqual(1000);
  });

  it('ends on the page whose oldest row is older than the window, even when the provider has more', async () => {
    const r = rig();
    const old = FROM.getTime() - 5000;
    r.getLiquidationsPage.mockResolvedValueOnce(page([liq(1, MID), liq(2, FROM.getTime() + 1000), liq(3, old)], 'c1'));
    const summary = await r.service.rereadWindow({ from: FROM, to: TO, apply: true });
    expect(r.getLiquidationsPage).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ stopReason: 'window_read', rowsRead: 3, rowsOutsideWindow: 1, inserted: 2 });
    expect(summary.oldestRowTime).toBe(new Date(old).toISOString());
  });

  it('does not write rows outside the window or rows the mapping refuses', async () => {
    const r = rig();
    const bad = { ...liq(9, MID), hash: '' };
    r.getLiquidationsPage.mockResolvedValueOnce(
      page([liq(1, TO.getTime() + 1), liq(2, TO.getTime()), liq(3, MID), bad, liq(4, FROM.getTime())], null, false)
    );
    const summary = await r.service.rereadWindow({ from: FROM, to: TO, apply: true });
    const written = (r.writeBatch.mock.calls[0][0] as RawLiquidationCreateInput[]).map((x) => Number(x.tid));
    expect(written).toEqual([2, 3, 4]); // both ends of the window are included
    expect(summary).toMatchObject({ rowsRead: 5, rowsOutsideWindow: 1, rowsInvalid: 1, distinctTids: 3 });
  });

  it('stops without a write when the provider answers an empty page', async () => {
    const r = rig();
    r.getLiquidationsPage.mockResolvedValueOnce(page([], null, false));
    const summary = await r.service.rereadWindow({ from: FROM, to: TO, apply: true });
    expect(r.writeBatch).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ pagesRead: 1, rowsRead: 0, estimatedCredits: 2, oldestRowTime: null, stopReason: 'window_read' });
  });

  it('stops as unusable when the provider has more rows but no new cursor', async () => {
    const r = rig();
    r.getLiquidationsPage.mockResolvedValueOnce(page(rows(1, 3), null, true));
    expect(await r.service.rereadWindow({ from: FROM, to: TO })).toMatchObject({
      stopReason: 'cursor_unusable',
      endedAtWindowEnd: false,
    });

    const again = rig();
    again.getLiquidationsPage
      .mockResolvedValueOnce(page(rows(1, 3), 'same'))
      .mockResolvedValueOnce(page(rows(10, 3), 'same'));
    expect(await again.service.rereadWindow({ from: FROM, to: TO })).toMatchObject({
      stopReason: 'cursor_unusable',
      pagesRead: 2,
    });
  });
});

describe('LiquidationRereadService bounds', () => {
  it('stops at the page cap and says so', async () => {
    const r = rig();
    let n = 0;
    r.getLiquidationsPage.mockImplementation(async () => {
      n++;
      return page([liq(n, MID - n)], `cursor-${n}`);
    });
    const summary = await r.service.rereadWindow({ from: FROM, to: TO });
    expect(REREAD_MAX_PAGES).toBe(400);
    expect(r.getLiquidationsPage).toHaveBeenCalledTimes(400);
    expect(summary).toMatchObject({ pagesRead: 400, stopReason: 'page_cap', endedAtWindowEnd: false, rowsRead: 400 });
    expect(r.sleep).toHaveBeenCalledTimes(399);
  });

  it('is not a page cap when the last allowed page is also the last of the window', async () => {
    const r = rig();
    let n = 0;
    r.getLiquidationsPage.mockImplementation(async () => {
      n++;
      return n < 400 ? page([liq(n, MID - n)], `cursor-${n}`) : page([liq(n, MID - n)], null, false);
    });
    expect(await r.service.rereadWindow({ from: FROM, to: TO })).toMatchObject({ pagesRead: 400, stopReason: 'window_read' });
  });

  it('refuses a window wider than 7 days before reading anything', async () => {
    const r = rig();
    const wide = new Date(FROM.getTime() + REREAD_MAX_WINDOW_MS + 1);
    expect(await refusalCode(r.service.rereadWindow({ from: FROM, to: wide }))).toBe('WINDOW_TOO_LONG');
    expect(r.getLiquidationsPage).not.toHaveBeenCalled();
    expect(r.writeBatch).not.toHaveBeenCalled();
  });

  it('accepts a window of exactly 7 days', async () => {
    const r = rig();
    r.getLiquidationsPage.mockResolvedValueOnce(page([], null, false));
    await expect(
      r.service.rereadWindow({ from: FROM, to: new Date(FROM.getTime() + REREAD_MAX_WINDOW_MS) })
    ).resolves.toMatchObject({ stopReason: 'window_read' });
  });

  it('refuses an empty, reversed or invalid window', async () => {
    const r = rig();
    expect(await refusalCode(r.service.rereadWindow({ from: TO, to: FROM }))).toBe('INVALID_WINDOW');
    expect(await refusalCode(r.service.rereadWindow({ from: FROM, to: FROM }))).toBe('INVALID_WINDOW');
    expect(await refusalCode(r.service.rereadWindow({ from: new Date('nope'), to: TO }))).toBe('INVALID_WINDOW');
    expect(r.getLiquidationsPage).not.toHaveBeenCalled();
  });

  it('retries a failed page up to twice, with a pause, then goes on', async () => {
    const r = rig();
    r.getLiquidationsPage
      .mockRejectedValueOnce(new Error('503'))
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce(page(rows(1, 5), null, false));
    const summary = await r.service.rereadWindow({ from: FROM, to: TO, apply: true });
    expect(r.getLiquidationsPage).toHaveBeenCalledTimes(3);
    expect(r.getLiquidationsPage.mock.calls.every((c) => c[0].cursor === undefined)).toBe(true);
    expect(r.sleep.mock.calls.map((c) => c[0])).toEqual([REREAD_RETRY_DELAY_MS, REREAD_RETRY_DELAY_MS]);
    expect(summary).toMatchObject({ pagesRead: 1, providerErrors: 2, stopReason: 'window_read', inserted: 5 });
  });

  it('stops on three provider errors in a row, and keeps what was written', async () => {
    const r = rig();
    r.getLiquidationsPage
      .mockResolvedValueOnce(page(rows(1, 5), 'c1'))
      .mockRejectedValue(new Error('502'));
    const summary = await r.service.rereadWindow({ from: FROM, to: TO, apply: true });
    expect(r.getLiquidationsPage).toHaveBeenCalledTimes(4); // 1 good page, then the failing one tried 3 times
    expect(summary).toMatchObject({
      pagesRead: 1,
      providerErrors: 3,
      stopReason: 'provider_errors',
      endedAtWindowEnd: false,
      inserted: 5,
    });
  });

  it('counts errors in a row, not errors in all: a success in between resets the count', async () => {
    const r = rig();
    r.getLiquidationsPage
      .mockRejectedValueOnce(new Error('x'))
      .mockRejectedValueOnce(new Error('x'))
      .mockResolvedValueOnce(page(rows(1, 2), 'c1'))
      .mockRejectedValueOnce(new Error('x'))
      .mockRejectedValueOnce(new Error('x'))
      .mockResolvedValueOnce(page(rows(10, 2), null, false));
    const summary = await r.service.rereadWindow({ from: FROM, to: TO });
    expect(summary).toMatchObject({ pagesRead: 2, providerErrors: 4, stopReason: 'window_read' });
  });

  it('treats an answer without a list as an error', async () => {
    const r = rig();
    r.getLiquidationsPage.mockResolvedValue({ success: false, has_more: false });
    expect(await r.service.rereadWindow({ from: FROM, to: TO })).toMatchObject({
      stopReason: 'provider_errors',
      pagesRead: 0,
      providerErrors: 3,
    });
  });

  it('stops when the database refuses a page, and says what it said', async () => {
    const writeBatch = jest
      .fn()
      .mockResolvedValueOnce({ inserted: 3, replaced: 0, skipped: 0, distinctTids: 3 })
      .mockRejectedValueOnce(new Error('connection terminated'));
    const r = rig({ writeBatch });
    r.getLiquidationsPage
      .mockResolvedValueOnce(page(rows(1, 3), 'c1'))
      .mockResolvedValueOnce(page(rows(10, 3), 'c2'));
    const summary = await r.service.rereadWindow({ from: FROM, to: TO, apply: true });
    expect(r.getLiquidationsPage).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ stopReason: 'write_failed', error: 'connection terminated', inserted: 3, endedAtWindowEnd: false });
  });
});

describe('LiquidationRereadService single pass', () => {
  it('refuses while the daily backfill (or any other pass) holds the guard, and reads nothing', async () => {
    const r = rig();
    const release = enterLiquidationPass('daily backfill');
    expect(release).not.toBeNull();
    try {
      expect(await refusalCode(r.service.rereadWindow({ from: FROM, to: TO }))).toBe('PASS_RUNNING');
      expect(r.getLiquidationsPage).not.toHaveBeenCalled();
    } finally {
      release?.();
    }
    r.getLiquidationsPage.mockResolvedValueOnce(page([], null, false));
    await expect(r.service.rereadWindow({ from: FROM, to: TO })).resolves.toMatchObject({ stopReason: 'window_read' });
  });

  it('refuses a second pass while the first one runs, and gives the guard back at the end', async () => {
    const r = rig();
    let answer: (response: LiquidationResponse) => void = () => undefined;
    r.getLiquidationsPage.mockReturnValueOnce(new Promise<LiquidationResponse>((resolve) => { answer = resolve; }));

    const first = r.service.rereadWindow({ from: FROM, to: TO });
    expect(activeLiquidationPass()).toBe('bounded re-read');
    expect(await refusalCode(r.service.rereadWindow({ from: FROM, to: TO }))).toBe('PASS_RUNNING');

    answer(page([], null, false));
    await first;
    expect(activeLiquidationPass()).toBeNull();
  });

  it('gives the guard back when the pass fails', async () => {
    const r = rig();
    r.getLiquidationsPage.mockRejectedValue(new Error('down'));
    await r.service.rereadWindow({ from: FROM, to: TO });
    expect(activeLiquidationPass()).toBeNull();
  });
});

describe('LiquidationRereadService summary', () => {
  it('does not write in a dry run, and previews with one map carried across the pages', async () => {
    const r = rig();
    r.getLiquidationsPage
      .mockResolvedValueOnce(page(rows(1, 4), 'c1'))
      .mockResolvedValueOnce(page(rows(5, 4), null, false));
    const summary = await r.service.rereadWindow({ from: FROM, to: TO });
    expect(r.writeBatch).not.toHaveBeenCalled();
    expect(r.previewBatch).toHaveBeenCalledTimes(2);
    expect(r.previewBatch.mock.calls[0][1]).toBe(r.previewBatch.mock.calls[1][1]);
    expect(summary.mode).toBe('dry-run');
  });

  it('adds up the repository counts, the distinct tids and the credits', async () => {
    const results = [
      { inserted: 6, replaced: 2, skipped: 1, distinctTids: 9 },
      { inserted: 1, replaced: 0, skipped: 3, distinctTids: 4 },
    ];
    const writeBatch = jest.fn(async () => results.shift() as (typeof results)[number]);
    const r = rig({ writeBatch });
    // tid 9 comes on both pages (a pair cut by the page boundary).
    r.getLiquidationsPage
      .mockResolvedValueOnce(page(rows(1, 9), 'c1'))
      .mockResolvedValueOnce(page([liq(9, MID - 100_000), ...rows(20, 3, MID - 200_000)], null, false));
    const summary = await r.service.rereadWindow({ from: FROM, to: TO, apply: true });
    expect(summary).toMatchObject({
      pagesRead: 2,
      rowsRead: 13,
      distinctTids: 12,
      inserted: 7,
      replaced: 2,
      skipped: 4,
      // 2 + ceil(9 / 10) = 3 and 2 + ceil(4 / 10) = 3
      estimatedCredits: 6,
    });
    // inserted + replaced + skipped is the pages' distinct tids (9 + 4), more than the 12 distinct by the shared tid.
    expect(summary.inserted + summary.replaced + summary.skipped).toBe(13);
  });

  it('prices a full page at 102 credits', async () => {
    const r = rig();
    r.getLiquidationsPage.mockResolvedValueOnce(page(rows(1, 1000), null, false));
    expect((await r.service.rereadWindow({ from: FROM, to: TO })).estimatedCredits).toBe(102);
  });

  it('normalizes a lowercase direction like the daily backfill does', async () => {
    const r = rig();
    r.getLiquidationsPage.mockResolvedValueOnce(
      page([{ ...liq(1, MID), liq_dir: 'long' as unknown as 'Long' }, { ...liq(2, MID), liq_dir: 'weird' as unknown as 'Long' }], null, false)
    );
    await r.service.rereadWindow({ from: FROM, to: TO, apply: true });
    const written = r.writeBatch.mock.calls[0][0] as RawLiquidationCreateInput[];
    expect(written.map((x) => x.liqDir)).toEqual(['Long', null]);
  });
});
