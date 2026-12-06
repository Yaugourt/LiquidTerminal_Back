/**
 * Redis keys and locks of the Perpetuals Overview's background reads.
 * The `v1` in a key is bumped when the shape of what it holds changes, so a
 * deploy never reads the old shape.
 */

/** The hourly price lines (7 days) of the markets the Overview shows, and when each was last wanted. */
export const PERPS_SERIES_PRICE_KEY = 'perps:series:price:v1';
/** The hourly funding lines (7 days) of the markets in the Overview's funding lists. */
export const PERPS_SERIES_FUNDING_KEY = 'perps:series:funding:v1';

/** One writer across instances: whoever holds the lock reads, the others serve the Redis copy. */
export const PERPS_SERIES_PRICE_LOCK = 'poll:perps-series:price';
export const PERPS_SERIES_FUNDING_LOCK = 'poll:perps-series:funding';
/** Seconds a lock outlives a process that died holding it; a running pass renews it. */
export const PERPS_SERIES_LOCK_TTL_S = 120;

/** A line or a market not seen for this long is dropped (ms). */
export const PERPS_SERIES_KEEP_MS = 3 * 3_600_000;
/** The copy in Redis outlives the longest line it may hold by one pass (s). */
export const PERPS_SERIES_REDIS_TTL_S = 4 * 3_600;
