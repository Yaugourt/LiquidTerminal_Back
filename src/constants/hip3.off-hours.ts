/*
 * The share of HIP-3 stock volume traded while New York is closed (`HIP3_OFF_HOURS_ENABLED`, `GET /hip3/off-hours`):
 * what is read, when, and what it weighs (DATA_BUDGET BK-P-111, BU-HL-46).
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
/** A market whose read failed is not asked again before this long. The other markets are read meanwhile. */
export const OFF_HOURS_RETRY_MS = HOUR_MS;
/** A market that failed this many times (half a day, an hour apart) is left out of the read in progress: the day then counts one market less, and says so. */
export const OFF_HOURS_MARKET_TRIES = 12;
/** The newest day of a healthy record is under 2 days old; past this it is old. */
export const OFF_HOURS_STALE_MS = 50 * HOUR_MS;
export const OFF_HOURS_MEMO_MS = 30_000;
