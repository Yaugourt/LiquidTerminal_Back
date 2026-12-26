import type { HLIndexerLiquidationsClient } from '../../clients/hypedexer/rest/liquidations/liquidations.client';
import { LiquidationRereadRefusedError } from '../../errors/liquidationReread.errors';
import type { HistoricalLiquidationRepository } from '../../repositories/interfaces/historical.repository.interface';
import type { RawLiquidationWriteResult } from '../../types/historical.types';
import type { Liquidation, LiquidationResponse } from '../../types/liquidations.types';
import { isValidLiquidation, normalizeLiquidationDirection, toRawLiquidationInput } from '../../utils/liquidation-input';
import { activeLiquidationPass, enterLiquidationPass } from '../../utils/liquidation-pass-guard';
import {
  REREAD_MAX_CONSECUTIVE_ERRORS,
  REREAD_MAX_PAGES,
  REREAD_MAX_RETRIES_PER_PAGE,
  REREAD_PAGE_DELAY_MS,
  REREAD_PAGE_SIZE,
  REREAD_RETRY_DELAY_MS,
  RereadStopReason,
  RereadSummary,
  assertValidWindow,
  estimateCallCredits,
} from '../../utils/liquidation-reread';
import { logDeduplicator } from '../../utils/logDeduplicator';

/** What the service needs: the provider's liquidation list, the table, and a clock for the pauses. */
export interface LiquidationRereadDependencies {
  client: Pick<HLIndexerLiquidationsClient, 'getLiquidationsPage'>;
  repository: Pick<HistoricalLiquidationRepository, 'writeBatch' | 'previewBatch'>;
  sleep: (ms: number) => Promise<void>;
}

/** A window to read again, and whether to write what is found. */
export interface RereadRequest {
  /** First instant of the window, included. */
  from: Date;
  /** Last instant of the window, included. */
  to: Date;
  /** False (the default): count what a write would do and change nothing. */
  apply?: boolean;
}

/**
 * Re-reads the provider's liquidation list for a chosen window and writes it through the
 * repository's `writeBatch`, so that a gap left by an outage of the live feed, or rows damaged
 * by an old bug (a liquidator-only row stored where the priced twin belonged), can be repaired.
 *
 * An operator's tool: nothing schedules it and no route calls it (the script
 * `npm run liquidations:reread` does). It goes through the same client as every other
 * liquidation read (circuit breaker, retries, credit meter; `getLiquidationsPage`, the one that
 * keeps the paging fields), newest row first, and never writes
 * anything else than `raw_liquidations`: the ingestion watermark is left alone, since a window in
 * the past must not move it.
 *
 * Bounds (all in `src/utils/liquidation-reread.ts`): a window of at most 7 days, at most 400
 * pages, one second between pages, two retries per page, three failed tries in a row end the
 * pass, and no pass while another one (this or the daily backfill) runs in the process.
 */
export class LiquidationRereadService {
  constructor(private readonly deps: LiquidationRereadDependencies) {}

  /**
   * Read a window again. Dry run unless `apply` is true; the counts are the ones an apply would
   * give (see `HistoricalLiquidationRepository.previewBatch`).
   * @returns what was read and written (or would be), and why the pass ended
   * @throws LiquidationRereadRefusedError when the window is invalid or another pass is running
   */
  public async rereadWindow(request: RereadRequest): Promise<RereadSummary> {
    const { from, to } = request;
    const apply = request.apply === true;
    assertValidWindow(from, to);

    const release = enterLiquidationPass('bounded re-read');
    if (!release) {
      throw new LiquidationRereadRefusedError(
        'PASS_RUNNING',
        `Another pass over the liquidation history is running in this process (${activeLiquidationPass()})`
      );
    }
    try {
      return await this.runPass(from, to, apply);
    } finally {
      release();
    }
  }

  private async runPass(from: Date, to: Date, apply: boolean): Promise<RereadSummary> {
    const fromMs = from.getTime();
    const toMs = to.getTime();
    const summary: RereadSummary = {
      mode: apply ? 'apply' : 'dry-run',
      window: { from: from.toISOString(), to: to.toISOString() },
      pagesRead: 0,
      rowsRead: 0,
      rowsOutsideWindow: 0,
      rowsInvalid: 0,
      distinctTids: 0,
      inserted: 0,
      replaced: 0,
      skipped: 0,
      estimatedCredits: 0,
      endedAtWindowEnd: false,
      stopReason: 'window_read',
      oldestRowTime: null,
      providerErrors: 0,
      error: null,
    };
    const tids = new Set<number>();
    // The state of the tids this dry run would have written, so a tid on two pages counts as in an apply.
    const pricedByTid = new Map<bigint, boolean>();
    const failures = { inARow: 0 };
    let oldestMs = Number.POSITIVE_INFINITY;
    let cursor: string | undefined;

    let stopReason: RereadStopReason | null = null;
    while (stopReason === null) {
      if (summary.pagesRead >= REREAD_MAX_PAGES) {
        stopReason = 'page_cap';
        break;
      }
      if (summary.pagesRead > 0) await this.deps.sleep(REREAD_PAGE_DELAY_MS);

      const response = await this.fetchPage(from, to, cursor, summary, failures);
      if (response === null) {
        stopReason = 'provider_errors';
        break;
      }

      const page = response.data ?? [];
      summary.pagesRead++;
      summary.rowsRead += page.length;
      summary.estimatedCredits += estimateCallCredits(page.length);

      const inWindow = page.filter((liq) => liq.time_ms >= fromMs && liq.time_ms <= toMs);
      const valid = inWindow.filter(isValidLiquidation);
      summary.rowsOutsideWindow += page.length - inWindow.length;
      summary.rowsInvalid += inWindow.length - valid.length;
      for (const liq of page) oldestMs = Math.min(oldestMs, liq.time_ms);

      if (valid.length > 0) {
        let counts: RawLiquidationWriteResult;
        try {
          const rows = valid.map((liq) => toRawLiquidationInput(normalizeLiquidationDirection(liq)));
          counts = apply
            ? await this.deps.repository.writeBatch(rows)
            : await this.deps.repository.previewBatch(rows, pricedByTid);
        } catch (error) {
          summary.error = error instanceof Error ? error.message : String(error);
          stopReason = 'write_failed';
          break;
        }
        summary.inserted += counts.inserted;
        summary.replaced += counts.replaced;
        summary.skipped += counts.skipped;
        for (const liq of valid) tids.add(liq.tid);
      }

      logDeduplicator.info('LiquidationRereadService: Page processed', {
        mode: summary.mode,
        page: summary.pagesRead,
        rows: page.length,
        inserted: summary.inserted,
        replaced: summary.replaced,
        skipped: summary.skipped,
      });

      stopReason = this.nextStep(response, page, fromMs, cursor);
      cursor = response.next_cursor ?? undefined;
    }

    summary.stopReason = stopReason;
    summary.endedAtWindowEnd = stopReason === 'window_read';
    summary.distinctTids = tids.size;
    summary.oldestRowTime = Number.isFinite(oldestMs) ? new Date(oldestMs).toISOString() : null;
    logDeduplicator.info('LiquidationRereadService: Pass ended', { ...summary });
    return summary;
  }

  /**
   * After a page: null to go on, else why to stop. The window is read newest first, so it is
   * done when the provider has no more rows, or the oldest row of the page is older than the
   * window's start (the provider's own window filter is not relied on).
   */
  private nextStep(
    response: LiquidationResponse,
    page: Liquidation[],
    fromMs: number,
    cursor: string | undefined
  ): RereadStopReason | null {
    if (page.length === 0 || !response.has_more) return 'window_read';
    if (page.some((liq) => liq.time_ms < fromMs)) return 'window_read';
    // Without a new cursor the next call would return this page again, for ever.
    if (!response.next_cursor || response.next_cursor === cursor) return 'cursor_unusable';
    return null;
  }

  /**
   * One page, tried up to 1 + REREAD_MAX_RETRIES_PER_PAGE times. Null when the pass must stop
   * on provider errors: failed tries in a row reached REREAD_MAX_CONSECUTIVE_ERRORS, or the
   * page's retries ran out. A failed call is not billed by the provider, so tries cost no credits.
   */
  private async fetchPage(
    from: Date,
    to: Date,
    cursor: string | undefined,
    summary: RereadSummary,
    failures: { inARow: number }
  ): Promise<LiquidationResponse | null> {
    for (let attempt = 0; attempt <= REREAD_MAX_RETRIES_PER_PAGE; attempt++) {
      if (attempt > 0) await this.deps.sleep(REREAD_RETRY_DELAY_MS);
      try {
        const response = await this.deps.client.getLiquidationsPage({
          start_time: from.toISOString(),
          end_time: to.toISOString(),
          limit: REREAD_PAGE_SIZE,
          order: 'DESC',
          cursor,
        });
        if (!response.success || !Array.isArray(response.data)) {
          throw new Error('The provider answered without a list of liquidations');
        }
        failures.inARow = 0;
        return response;
      } catch (error) {
        failures.inARow++;
        summary.providerErrors++;
        logDeduplicator.warn('LiquidationRereadService: Provider error', {
          page: summary.pagesRead + 1,
          attempt: attempt + 1,
          failuresInARow: failures.inARow,
          error: error instanceof Error ? error.message : String(error),
        });
        if (failures.inARow >= REREAD_MAX_CONSECUTIVE_ERRORS) return null;
      }
    }
    return null;
  }
}
