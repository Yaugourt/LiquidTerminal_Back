/**
 * Machine codes that say why a block of the Traders section is not `ok`. The front maps them to words. Block statuses
 * and sources are the Perpetuals ones (`contracts/perps/status.ts`).
 */
export const TRADERS_REASON = {
  /** Hyperliquid's ranking file could not be read and no copy is held: the figures of the listed accounts are missing. */
  FILE_NO_COPY: 'TRADERS_FILE_NO_COPY',
  /** The ranking file copy is older than its limit. */
  FILE_STALE: 'TRADERS_FILE_STALE',
  /** The count of addresses that traded in 24 h could not be read from the data indexer. */
  ACTIVE_NOT_READ: 'TRADERS_ACTIVE_NOT_READ',
  /** One of the data indexer's rankings (7 d, 30 d, all time) could not be read. */
  RANKING_NOT_READ: 'TRADERS_RANKING_NOT_READ',
  /** A ranking was recomputed by the data indexer longer ago than three of its periods. */
  RANKING_STALE: 'TRADERS_RANKING_STALE',
  /** The hourly samples of the active count are not readable, or none is stored yet. */
  SERIES_EMPTY: 'TRADERS_SERIES_EMPTY',
  /** The last stored hourly sample is older than its limit: the sampling stopped or the copy is old. */
  SERIES_STALE: 'TRADERS_SERIES_STALE',
  /** The data indexer's list of the most active addresses could not be read for this window. */
  ACTIVE_LIST_NOT_READ: 'TRADERS_ACTIVE_LIST_NOT_READ',
  /** Our liquidation table could not be counted, or it holds no liquidation in the window: the ingestion was off, not the market quiet. */
  LIQUIDATIONS_NOT_READ: 'TRADERS_LIQUIDATIONS_NOT_READ',
  /** The last liquidation we stored is older than its limit: the end of the window is missing from the counts. */
  LIQUIDATIONS_STALE: 'TRADERS_LIQUIDATIONS_STALE',
  /** The positioning loop has left no copy of its cohort's wallets. */
  COHORT_NO_COPY: 'TRADERS_COHORT_NO_COPY',
  /** The cohort copy is older than two of its periods. */
  COHORT_STALE: 'TRADERS_COHORT_STALE',
  /** The positioning loop has left no copy of its members' open positions. */
  POSITIONS_NO_COPY: 'TRADERS_POSITIONS_NO_COPY',
  /** The positions copy is older than two of its periods. */
  POSITIONS_STALE: 'TRADERS_POSITIONS_STALE',
  /** The market snapshot has no native market: the current funding rates are missing. */
  RATES_NO_COPY: 'TRADERS_RATES_NO_COPY',
  /** The native markets' copy is older than its limit: the rates are not the current ones. */
  RATES_STALE: 'TRADERS_RATES_STALE',
  /** No sample of the fees paid in 24 h is stored at the end of a UTC day. */
  FEES_EMPTY: 'TRADERS_FEES_EMPTY',
  /** The hourly samples behind the daily series could not be read, and no earlier read is held: nothing is known of what is stored. */
  SAMPLES_NOT_READ: 'TRADERS_SAMPLES_NOT_READ',
  /** The newest closed day of a daily series is older than its limit: the days after it are missing. */
  DAYS_STALE: 'TRADERS_DAYS_STALE',
  /** The liquidated wallets have not been counted by day yet, or our liquidation table holds no whole day. */
  LIQUIDATED_DAYS_EMPTY: 'TRADERS_LIQUIDATED_DAYS_EMPTY',
  /** The HYPE section has left no copy of the daily closes of Bitcoin. */
  BTC_NO_COPY: 'TRADERS_BTC_NO_COPY',
  /** The vault list copy is missing: no address can be marked as a vault (the mark is `null`, never `false`). */
  VAULTS_NO_COPY: 'TRADERS_VAULTS_NO_COPY',
  /** The poller's copies of the top lists have run out and none was read since the start. */
  TOP_LISTS_NO_COPY: 'TRADERS_TOP_LISTS_NO_COPY',
  /** The last copy of the top lists is older than five minutes: the poller has stopped. */
  TOP_LISTS_STALE: 'TRADERS_TOP_LISTS_STALE',
} as const;
export type TradersReason = (typeof TRADERS_REASON)[keyof typeof TRADERS_REASON];
