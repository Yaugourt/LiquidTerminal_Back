/*
 * The share of HIP-3 stock volume traded while New York is closed (`HIP3_OFF_HOURS_ENABLED`, `GET /hip3/off-hours`):
 * what is read, when, and how much it can spend (DATA_BUDGET BK-P-111, BU-HD-74).
 */

const HOUR_MS = 3_600_000;

/** One key with no expiry: the days read, the read in progress and the tries. */
export const OFF_HOURS_KEY = 'hip3:off-hours:v1';
export const OFF_HOURS_LOCK = 'lock:hip3:off-hours';
export const OFF_HOURS_LOCK_TTL_S = 120;
export const OFF_HOURS_TICK_MS = 5 * 60_000;
/** A New York day is read from this long after it ends. */
export const OFF_HOURS_SETTLE_MS = 10 * 60_000;
/** Markets read: the largest HIP-3 stock markets by 24 h volume when the read starts. */
export const OFF_HOURS_MARKETS = 10;
/** Closed New York days read the first time (and looked back over for a missing one). */
export const OFF_HOURS_FIRST_DAYS = 30;
/** Days kept and served. */
export const OFF_HOURS_KEEP_DAYS = 90;
/** Tries a UTC day, failed ones included: ten markets and as many again. A failed one waits. */
export const OFF_HOURS_TRIES = { perDay: 20, retryMs: HOUR_MS } as const;
/** A market that failed this many times is left out of the read in progress. */
export const OFF_HOURS_MARKET_TRIES = 3;
/** The newest day of a healthy record is under 2 days old; past this it is old. */
export const OFF_HOURS_STALE_MS = 50 * HOUR_MS;
export const OFF_HOURS_MEMO_MS = 30_000;
