import { HypeDexerLiquidationsWSClient } from '../../clients/hypedexer/websocket/liquidations.ws.client';
import { Liquidation, AggregatedLiquidation } from '../../types/liquidations.types';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { isPricedLiquidation } from '../../utils/liquidation-pricing';
import { redisService } from '../../core/redis.service';

/**
 * Callback type for processed liquidation events
 */
export type ProcessedLiquidationCallback = (liquidations: AggregatedLiquidation[]) => void;

/**
 * Liquidations WebSocket Service
 * 
 * Bridges HypeDexer WebSocket to internal consumers:
 * - Receives real-time liquidations from HypeDexer WS
 * - Validates and filters data
 * - Aggregates multiple liquidations from same user/coin/direction
 * - Broadcasts to internal WebSocket server and SSE manager
 * 
 * Follows singleton pattern.
 */
/**
 * A liquidation of one coin fills near that coin's mark. A fill price off by
 * more than 2x means the row mixes coins (or is otherwise corrupt).
 */
export function isPriceCoherent(liq: Pick<Liquidation, 'fill_px_vwap' | 'mark_px'>): boolean {
  if (liq.fill_px_vwap == null || !(liq.fill_px_vwap > 0) || !(liq.mark_px > 0)) return true;
  const ratio = liq.fill_px_vwap / liq.mark_px;
  return ratio >= 0.5 && ratio <= 2;
}

export class LiquidationsWebSocketService {
  private static instance: LiquidationsWebSocketService;

  // External WS client
  private readonly hypeDexerClient: HypeDexerLiquidationsWSClient;

  // Callbacks for processed liquidations (aggregated)
  private processedCallbacks: Set<ProcessedLiquidationCallback> = new Set();

  // Callbacks for raw validated liquidations (before aggregation) — used by ingestion service
  private rawLiquidationCallbacks: Set<(liquidations: Liquidation[]) => void> = new Set();

  // Deduplication: recently seen tids, with whether a priced row was seen under that tid. The
  // indexer can send a liquidator-only row and the priced row under one tid: the first one seen
  // must not shut the other out, or a priced liquidation would reach neither alerts nor the DB.
  private recentTids: Map<number, boolean> = new Map();
  private static readonly MAX_RECENT_TIDS = 10000;
  private static readonly TID_CLEANUP_INTERVAL = 60000; // 1 minute

  // Aggregation settings
  private static readonly MIN_AGGREGATION_COUNT = 2;
  private static readonly AGGREGATION_WINDOW_MS = 1000; // 1 second window for aggregation

  /**
   * Max age for a liquidation to still be worth an alert.
   *
   * On every (re)subscribe HypeDexer replays a backlog on the same channel:
   * measured at 76 events aged 97s to 34min, with no `isSnapshot` flag to
   * distinguish them (the allFills channel has one, this one does not). Without
   * this cut-off, each reconnect would fire dozens of Telegram alerts for
   * liquidations that happened half an hour ago.
   *
   * Genuinely live events arrive within ~1-3s, so 60s leaves a wide margin
   * while staying below the observed replay floor. Raw consumers (historical DB
   * ingestion) are deliberately NOT filtered: there the backlog is real history
   * and fills the gap left by a disconnect.
   */
  private static readonly ALERTABLE_MAX_AGE_MS = 60_000;

  // Pending liquidations for aggregation (grouped by user_coin_dir)
  private pendingAggregation: Map<string, Liquidation[]> = new Map();
  private aggregationTimer: NodeJS.Timeout | null = null;

  // Redis keys for state sync across instances
  private static readonly LAST_TID_KEY = 'liquidations:ws:lastTid';

  private constructor() {
    this.hypeDexerClient = HypeDexerLiquidationsWSClient.getInstance();

    // Register callback for liquidations from HypeDexer
    this.hypeDexerClient.onLiquidation((liquidations) => {
      this.handleIncomingLiquidations(liquidations);
    });

    // Start TID cleanup interval
    setInterval(() => this.cleanupRecentTids(), LiquidationsWebSocketService.TID_CLEANUP_INTERVAL);

    logDeduplicator.info('LiquidationsWebSocketService: Initialized');
  }

  /**
   * Get singleton instance
   */
  public static getInstance(): LiquidationsWebSocketService {
    if (!LiquidationsWebSocketService.instance) {
      LiquidationsWebSocketService.instance = new LiquidationsWebSocketService();
    }
    return LiquidationsWebSocketService.instance;
  }

  /**
   * Start the WebSocket service
   * Called by ClientInitializerService
   */
  public start(): void {
    logDeduplicator.info('LiquidationsWebSocketService: Starting');
    this.hypeDexerClient.start();
  }

  /**
   * Stop the WebSocket service
   */
  public stop(): void {
    logDeduplicator.info('LiquidationsWebSocketService: Stopping');
    this.hypeDexerClient.stop();
    this.processedCallbacks.clear();
    this.rawLiquidationCallbacks.clear();

    if (this.aggregationTimer) {
      clearTimeout(this.aggregationTimer);
      this.aggregationTimer = null;
    }
  }

  /**
   * Register a callback for processed liquidation events (aggregated)
   * Returns unsubscribe function
   */
  public onProcessedLiquidation(callback: ProcessedLiquidationCallback): () => void {
    this.processedCallbacks.add(callback);
    return () => {
      this.processedCallbacks.delete(callback);
    };
  }

  /**
   * Register a callback for raw validated liquidations (before aggregation)
   * Used by ingestion service to persist individual liquidations to DB
   * Returns unsubscribe function
   */
  public onRawLiquidation(callback: (liquidations: Liquidation[]) => void): () => void {
    this.rawLiquidationCallbacks.add(callback);
    return () => {
      this.rawLiquidationCallbacks.delete(callback);
    };
  }

  /**
   * Get service statistics
   */
  public getStats(): {
    hypeDexerState: string;
    isSubscribed: boolean;
    callbackCount: number;
    recentTidsCount: number;
    pendingAggregationCount: number;
  } {
    const hypeDexerStats = this.hypeDexerClient.getStats();
    return {
      hypeDexerState: hypeDexerStats.state,
      isSubscribed: hypeDexerStats.isSubscribed,
      callbackCount: this.processedCallbacks.size,
      recentTidsCount: this.recentTids.size,
      pendingAggregationCount: this.pendingAggregation.size,
    };
  }

  // ============================================================================
  // PRIVATE METHODS
  // ============================================================================

  /**
   * Handle incoming liquidations from HypeDexer
   */
  private handleIncomingLiquidations(liquidations: Liquidation[]): void {
    // Filter out duplicates and invalid data
    const validLiquidations = liquidations.filter((liq) => this.validateAndDedupe(liq));

    if (validLiquidations.length === 0) {
      return;
    }

    logDeduplicator.debug('LiquidationsWebSocketService: Processing liquidations', {
      received: liquidations.length,
      valid: validLiquidations.length,
    });

    // Notify raw liquidation consumers (historical DB ingestion) before aggregation
    for (const callback of this.rawLiquidationCallbacks) {
      try {
        callback(validLiquidations);
      } catch (error) {
        logDeduplicator.error('LiquidationsWebSocketService: Raw liquidation callback error', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Add to aggregation buffer. Rows whose fill price is nowhere near the
    // mark of their coin are not one coin's liquidation: the upstream stream
    // has sent rows that sum several coins of one wallet under the first
    // coin's name (2.86M "BTC" at $0.11 with BTC marked at $85K). They stay in
    // the historical DB for the totals but never reach an alert.
    for (const liq of validLiquidations) {
      if (!isPriceCoherent(liq)) {
        logDeduplicator.warn('LiquidationsWebSocketService: Incoherent liquidation kept out of alerts', {
          tid: liq.tid,
          coin: liq.coin,
          fill_px_vwap: liq.fill_px_vwap,
          mark_px: liq.mark_px,
        });
        continue;
      }
      this.addToAggregationBuffer(liq);
    }

    // Schedule aggregation flush if not already scheduled
    this.scheduleAggregationFlush();
  }

  /**
   * Validate liquidation and check for duplicates
   */
  private validateAndDedupe(liq: Liquidation): boolean {
    // Check for duplicate tid. The one exception is a priced row after a liquidator-only row of
    // the same tid: it goes through once (a second priced row is a duplicate again).
    const priced = isPricedLiquidation(liq.liq_dir, liq.notional_total);
    const seenPriced = this.recentTids.get(liq.tid);
    if (seenPriced !== undefined && (seenPriced || !priced)) {
      return false;
    }

    // Validate required fields
    if (!liq.tid || !liq.coin || !liq.hash || !liq.liquidated_user) {
      logDeduplicator.warn('LiquidationsWebSocketService: Invalid liquidation data', {
        tid: liq.tid,
        coin: liq.coin,
      });
      return false;
    }

    // Validate numeric fields
    if (
      !Number.isFinite(liq.notional_total) ||
      liq.notional_total < 0 ||
      !Number.isFinite(liq.mark_px) ||
      liq.mark_px <= 0
    ) {
      logDeduplicator.warn('LiquidationsWebSocketService: Invalid numeric values', {
        tid: liq.tid,
        notional_total: liq.notional_total,
        mark_px: liq.mark_px,
      });
      return false;
    }

    // Mark as seen
    this.recentTids.set(liq.tid, priced);

    return true;
  }

  /**
   * Add liquidation to aggregation buffer
   */
  private addToAggregationBuffer(liq: Liquidation): void {
    const key = `${liq.liquidated_user}_${liq.coin}_${liq.liq_dir}`;

    if (!this.pendingAggregation.has(key)) {
      this.pendingAggregation.set(key, []);
    }

    this.pendingAggregation.get(key)!.push(liq);
  }

  /**
   * Schedule aggregation flush
   */
  private scheduleAggregationFlush(): void {
    if (this.aggregationTimer) {
      return; // Already scheduled
    }

    this.aggregationTimer = setTimeout(() => {
      this.aggregationTimer = null;
      // A bare timer: anything thrown here is an uncaughtException and restarts the back.
      try {
        this.flushAggregation();
      } catch (error) {
        logDeduplicator.error('LiquidationsWebSocketService: Aggregation flush error', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }, LiquidationsWebSocketService.AGGREGATION_WINDOW_MS);
  }

  /**
   * Flush aggregation buffer and broadcast
   */
  private flushAggregation(): void {
    if (this.pendingAggregation.size === 0) {
      return;
    }

    const result: AggregatedLiquidation[] = [];

    for (const [key, liquidations] of this.pendingAggregation) {
      // Always aggregate (even single liquidations get metadata). A malformed row
      // (e.g. no `liquidators` list) skips its own group, not the others.
      try {
        result.push(this.createAggregatedLiquidation(liquidations));
      } catch (error) {
        logDeduplicator.error('LiquidationsWebSocketService: Malformed liquidation skipped', {
          key,
          tids: liquidations.map((l) => l.tid),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Clear buffer (also when a group was skipped, or it would throw again on every flush)
    this.pendingAggregation.clear();

    if (result.length === 0) {
      return;
    }

    // Sort by time_ms
    result.sort((a, b) => a.time_ms - b.time_ms);

    // Update last seen tid in Redis (on everything, replay included)
    this.updateLastTid(result);

    // Alert consumers only ever see fresh events, never the replayed backlog.
    const now = Date.now();
    const alertable = result.filter(
      (liq) => now - liq.time_ms <= LiquidationsWebSocketService.ALERTABLE_MAX_AGE_MS
    );

    if (alertable.length < result.length) {
      logDeduplicator.info('LiquidationsWebSocketService: Dropped replayed liquidations', {
        dropped: result.length - alertable.length,
        kept: alertable.length,
      });
    }

    if (alertable.length === 0) {
      return;
    }

    logDeduplicator.debug('LiquidationsWebSocketService: Broadcasting aggregated liquidations', {
      count: alertable.length,
    });

    // Notify all callbacks
    for (const callback of this.processedCallbacks) {
      try {
        callback(alertable);
      } catch (error) {
        logDeduplicator.error('LiquidationsWebSocketService: Callback error', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Create aggregated liquidation from multiple liquidations
   * (Same logic as in liquidations.service.ts)
   */
  private createAggregatedLiquidation(liquidations: Liquidation[]): AggregatedLiquidation {
    // Sort by time_ms ascending
    const sorted = [...liquidations].sort((a, b) => a.time_ms - b.time_ms);
    const first = sorted[0];
    const last = sorted[sorted.length - 1];

    // Calculate sums
    let totalNotional = 0;
    let totalSize = 0;
    let totalFeeToLiquidated = 0;
    const allTids: number[] = [];
    const liquidatorsSet = new Set<string>();

    for (const liq of sorted) {
      totalNotional += liq.notional_total;
      totalSize += liq.size_total;
      totalFeeToLiquidated += liq.fee_total_liquidated;
      allTids.push(liq.tid);

      for (const liquidator of liq.liquidators) {
        liquidatorsSet.add(liquidator);
      }
    }

    // Calculate weighted average prices
    let weightedMarkPx = 0;
    let weightedFillPx = 0;

    for (const liq of sorted) {
      const weight = liq.size_total / totalSize;
      weightedMarkPx += liq.mark_px * weight;
      weightedFillPx += (liq.fill_px_vwap ?? liq.mark_px) * weight;
    }

    const aggregated: AggregatedLiquidation = {
      time: first.time,
      time_ms: first.time_ms,
      coin: first.coin,
      hash: first.hash,
      liquidated_user: first.liquidated_user,
      liq_dir: first.liq_dir,
      method: first.method,

      // Aggregated values
      size_total: Math.round(totalSize * 100) / 100,
      notional_total: Math.round(totalNotional * 100) / 100,
      fill_px_vwap: Math.round(weightedFillPx * 100) / 100,
      mark_px: Math.round(weightedMarkPx * 100) / 100,
      fee_total_liquidated: Math.round(totalFeeToLiquidated * 100) / 100,

      liquidators: Array.from(liquidatorsSet),
      liquidator_count: liquidatorsSet.size,
      tid: first.tid,

      // Aggregation metadata
      aggregation: {
        isAggregated: true as const,
        count: sorted.length,
        timeRangeMs: [first.time_ms, last.time_ms],
        originalTids: allTids,
        totalNotional: Math.round(totalNotional * 100) / 100,
        totalSize: Math.round(totalSize * 100) / 100,
        avgMarkPrice: Math.round(weightedMarkPx * 100) / 100,
        avgFillPrice: Math.round(weightedFillPx * 100) / 100,
        uniqueLiquidators: Array.from(liquidatorsSet),
      },
    };

    return aggregated;
  }

  /**
   * Update last seen tid in Redis for multi-instance sync
   */
  private async updateLastTid(liquidations: AggregatedLiquidation[]): Promise<void> {
    try {
      const maxTid = Math.max(...liquidations.map((l) => l.tid));
      await redisService.set(LiquidationsWebSocketService.LAST_TID_KEY, maxTid.toString());
    } catch (error) {
      logDeduplicator.warn('LiquidationsWebSocketService: Failed to update last tid', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Cleanup old tids from deduplication set
   */
  private cleanupRecentTids(): void {
    if (this.recentTids.size > LiquidationsWebSocketService.MAX_RECENT_TIDS) {
      // Keep only the last half
      const tidsArray = Array.from(this.recentTids);
      const toKeep = tidsArray.slice(-LiquidationsWebSocketService.MAX_RECENT_TIDS / 2);
      this.recentTids = new Map(toKeep);

      logDeduplicator.info('LiquidationsWebSocketService: Cleaned up recent tids', {
        before: tidsArray.length,
        after: this.recentTids.size,
      });
    }
  }
}
