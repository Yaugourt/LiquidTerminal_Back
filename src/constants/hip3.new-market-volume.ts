/*
 * A new HIP-3 market's volume 1, 7, 30 and 90 days after listing (`HIP3_NEW_MARKET_VOLUME_ENABLED`,
 * `GET /hip3/new-market-volume`): what is read, when, and what it weighs (DATA_BUDGET BK-P-112, BU-HL-47).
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
/** Markets read in one look at most (weight 21 each at most): the first pass over 254 markets takes 26 looks. */
export const NEW_MARKET_VOLUME_READS_PER_RUN = 10;
/**
 * A market whose read failed waits, twice as long after each failure in a row, a day at most. Nothing is recorded for a
 * read that was not answered. The other markets are read meanwhile.
 */
export const NEW_MARKET_VOLUME_RETRY = { firstMs: HOUR_MS, maxMs: 24 * HOUR_MS } as const;
export const NEW_MARKET_VOLUME_STALE_MS = 3 * HOUR_MS;
export const NEW_MARKET_VOLUME_MEMO_MS = 30_000;
