/*
 * A new HIP-3 market's volume 1, 7, 30 and 90 days after listing (`HIP3_NEW_MARKET_VOLUME_ENABLED`,
 * `GET /hip3/new-market-volume`): what is read, when, and how much it can spend (DATA_BUDGET BK-P-112, BU-HD-75).
 */

const HOUR_MS = 3_600_000;

/** One key with no expiry: the markets, the volumes found and the tries. */
export const NEW_MARKET_VOLUME_KEY = 'hip3:new-market-volume:v1';
export const NEW_MARKET_VOLUME_LOCK = 'lock:hip3:new-market-volume';
export const NEW_MARKET_VOLUME_LOCK_TTL_S = 120;
export const NEW_MARKET_VOLUME_TICK_MS = 10 * 60_000;
/** Days after the day of listing that are compared: day 1 is the first whole UTC day. */
export const NEW_MARKET_DAYS = [1, 7, 30, 90] as const;
export type NewMarketDay = (typeof NEW_MARKET_DAYS)[number];
/** A day is looked up from this long after it ends: our own table has had time to be filled. */
export const NEW_MARKET_SETTLE_MS = 6 * HOUR_MS;
/**
 * Paid reads a UTC day, failed ones included, one market each (at most 11 credits). The first pass over some 260 markets
 * takes three days. A failed one waits.
 */
export const NEW_MARKET_VOLUME_TRIES = { perDay: 100, retryMs: HOUR_MS } as const;
/** A market whose read failed this many times is recorded without the days asked. */
export const NEW_MARKET_VOLUME_MARKET_TRIES = 3;
export const NEW_MARKET_VOLUME_STALE_MS = 3 * HOUR_MS;
export const NEW_MARKET_VOLUME_MEMO_MS = 30_000;
