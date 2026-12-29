import { BaseRepository } from './base.repository.interface';
import { RawLiquidationCreateInput, RawLiquidationWriteResult, IngestionStateResponse, HistoricalStats, RawChartBucket } from '../../types/historical.types';
import { Liquidation } from '../../types/liquidations.types';

/** A named time window for the multi-period queries. */
export interface HistoricalStatsWindow {
  key: string;
  since: Date;
}

export interface HistoricalChartWindow extends HistoricalStatsWindow {
  bucketSizeMinutes: number;
}

/**
 * Repository interface for historical liquidation data.
 */
export interface HistoricalLiquidationRepository extends BaseRepository {
  /**
   * Write a batch of raw liquidations, one row per `tid`: the priced row wins
   * inside the batch, a stored liquidator-only row is replaced by a priced row
   * of the same `tid`, and nothing else is overwritten.
   * @returns What the batch did, counted on distinct tids
   */
  writeBatch(data: RawLiquidationCreateInput[]): Promise<RawLiquidationWriteResult>;

  /**
   * What `writeBatch` would return for the same batch, without writing: the dry run of a
   * re-read. Reads what is stored for the batch's tids and applies the same rule in memory.
   * `pricedByTid` is the state of the tids this pass already wrote (in a dry run, "wrote"
   * means "would have written") and is updated in place: a tid seen again on a later page
   * then counts as the second write would, not as a first one.
   * @param pricedByTid tid to "its row is priced", for the tids of the earlier batches of the pass
   */
  previewBatch(
    data: RawLiquidationCreateInput[],
    pricedByTid: Map<bigint, boolean>
  ): Promise<RawLiquidationWriteResult>;

  /**
   * Get total row count in raw_liquidations table
   */
  count(): Promise<number>;

  /** The time of the oldest liquidation of the table; null when it holds none. */
  oldestTime(): Promise<Date | null>;

  /**
   * Upsert the single-row ingestion state watermark
   */
  upsertIngestionState(lastTid: bigint, lastTimeMs: bigint, newCount: number): Promise<void>;

  /**
   * Get current ingestion state (for monitoring)
   */
  getIngestionState(): Promise<IngestionStateResponse | null>;

  /**
   * Get aggregated stats for liquidations since a given date.
   * Uses DB-level aggregation (one statement, one scan) for performance.
   * @param coin Optional coin filter (e.g. "BTC")
   */
  getStats(since: Date, coin?: string): Promise<HistoricalStats>;

  /**
   * `getStats` (no coin filter) for several windows at once, keyed by window.
   */
  getStatsForPeriods(windows: HistoricalStatsWindow[]): Promise<Map<string, HistoricalStats>>;

  /**
   * Get time-bucketed chart data using epoch-based bucketing.
   * Works for arbitrary intervals (5min, 15min, 1h, etc.) on all PostgreSQL versions.
   * @param since Start of the time window
   * @param bucketSizeMinutes Bucket size in minutes (e.g. 5, 15, 60)
   * @param coin Optional coin filter
   */
  getChart(since: Date, bucketSizeMinutes: number, coin?: string): Promise<RawChartBucket[]>;

  /**
   * `getChart` (no coin filter) for several windows at once, each with its own
   * bucket size, keyed by window.
   */
  getChartForPeriods(windows: HistoricalChartWindow[]): Promise<Map<string, RawChartBucket[]>>;

  /**
   * The largest liquidations since `since`, at least `minNotional` USD, one
   * row per liquidation (same dedup as the stats), largest first.
   */
  getTopEvents(since: Date, minNotional: number, limit: number): Promise<Liquidation[]>;
}
