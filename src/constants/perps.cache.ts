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

/** The open interest caps of the HIP-3 markets and the markets at their cap, as the caps loop keeps them. */
export const PERPS_CAPS_KEY = 'perps:caps:v1';
/** The category of each HIP-3 market, as the categories loop keeps them. */
export const PERPS_CATEGORIES_KEY = 'perps:categories:v1';
export const PERPS_CAPS_LOCK = 'poll:perps-reference:caps';
export const PERPS_CATEGORIES_LOCK = 'poll:perps-reference:categories';
/** Seconds a reference lock outlives a process that died holding it; a running pass renews it. */
export const PERPS_REFERENCE_LOCK_TTL_S = 120;

/** The caps are read again this often (ms): a deployer changes one by an act, not by the minute. */
export const PERPS_CAPS_EVERY_MS = 10 * 60_000;
/** The categories are read again this often (ms): a deployer lists a market a few times a week. */
export const PERPS_CATEGORIES_EVERY_MS = 3_600_000;
/** A copy older than three times its cadence is `stale`. */
export const PERPS_CAPS_STALE_AFTER_MS = 3 * PERPS_CAPS_EVERY_MS;
export const PERPS_CATEGORIES_STALE_AFTER_MS = 3 * PERPS_CATEGORIES_EVERY_MS;
/** The copies outlive a missed pass: a cap is served for an hour, a category for six (s). */
export const PERPS_CAPS_REDIS_TTL_S = 3_600;
export const PERPS_CATEGORIES_REDIS_TTL_S = 6 * 3_600;
