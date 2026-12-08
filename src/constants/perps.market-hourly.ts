/**
 * Parameters of the hourly table of the Perpetuals markets (`perp_market_hourly`):
 * how long a row is kept, how the retention job deletes, what a read may ask for.
 */

/** A row older than this is deleted by the daily job. The longest chart of the pages is a year. */
export const MARKET_HOURLY_KEEP_DAYS = 400;

/** Rows a retention statement deletes at most: a batch is short, so it never holds a lock for long. */
export const MARKET_HOURLY_DELETE_BATCH = 10_000;
/** Batches one retention run may take. 1,000 of them is 10 M rows, over three years of the table: a bound, never reached. */
export const MARKET_HOURLY_MAX_BATCHES = 1_000;
/** The first retention run waits this long after the process starts, so it does not join the start-up burst. */
export const MARKET_HOURLY_FIRST_RETENTION_DELAY_MS = 10 * 60_000;
/** One run a day. A restart runs it once more: deleting what is already gone is free. */
export const MARKET_HOURLY_RETENTION_EVERY_MS = 24 * 3_600_000;
export const MARKET_HOURLY_RETENTION_LOCK = 'poll:perps-market-hourly:retention';
/** A run is a few statements; the lock is renewed while it lasts, so this is only how long a dead process keeps it. */
export const MARKET_HOURLY_RETENTION_LOCK_TTL_S = 300;

/** The most hours a read may ask for: the kept span plus a day. A wider window is a caller's mistake. */
export const MARKET_HOURLY_MAX_WINDOW_HOURS = (MARKET_HOURLY_KEEP_DAYS + 1) * 24;

/** The widths of the columns the id and the DEX are stored in (`VARCHAR`): a longer one would fail the whole batch. */
export const MARKET_ID_MAX_LENGTH = 40;
export const MARKET_DEX_MAX_LENGTH = 16;

/** `source` of a row written by the sampler. */
export const MARKET_HOURLY_SOURCE_SNAPSHOT = 'snapshot';
