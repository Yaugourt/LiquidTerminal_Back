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
/** The ceilings of the HIP-3 DEXes (`perpDexLimits`), as the limits loop keeps them. */
export const PERPS_LIMITS_KEY = 'perps:limits:v1';
export const PERPS_CAPS_LOCK = 'poll:perps-reference:caps';
export const PERPS_LIMITS_LOCK = 'poll:perps-reference:limits';
export const PERPS_CATEGORIES_LOCK = 'poll:perps-reference:categories';
/** Seconds a reference lock outlives a process that died holding it; a running pass renews it. */
export const PERPS_REFERENCE_LOCK_TTL_S = 120;

/** The caps are read again this often (ms): a deployer changes one by an act, not by the minute. */
export const PERPS_CAPS_EVERY_MS = 10 * 60_000;
/** The categories are read again this often (ms): a deployer lists a market a few times a week. */
export const PERPS_CATEGORIES_EVERY_MS = 3_600_000;
/**
 * The DEX ceilings are read again this often (ms): a ceiling moves by an act of its deployer, and what moves by the
 * minute (the open interest) is not read here. 9 DEXes x 3 credits x 24 = 648 credits a day.
 */
export const PERPS_LIMITS_EVERY_MS = 3_600_000;
/** A copy older than three times its cadence is `stale`. */
export const PERPS_CAPS_STALE_AFTER_MS = 3 * PERPS_CAPS_EVERY_MS;
export const PERPS_LIMITS_STALE_AFTER_MS = 3 * PERPS_LIMITS_EVERY_MS;
export const PERPS_CATEGORIES_STALE_AFTER_MS = 3 * PERPS_CATEGORIES_EVERY_MS;
/** The copies outlive a missed pass: a cap is served for an hour, a category and a ceiling for six, past their stale limit (s). */
export const PERPS_CAPS_REDIS_TTL_S = 3_600;
export const PERPS_LIMITS_REDIS_TTL_S = 6 * 3_600;
export const PERPS_CATEGORIES_REDIS_TTL_S = 6 * 3_600;

/**
 * The scheduler's views of the Overview. A view's value is kept by the view
 * scheduler under `<key>:swr`; the key is also the name it goes by in the
 * status route.
 */
export const PERPS_ORDER_COST_VIEW_KEY = 'perps:ordercost:v1';
export const PERPS_TWAP_VIEW_KEY = 'perps:twap:v1';

/** The order cost is read again this often while the Overview is open (s), and this often when nobody looks (an hour old at most, so the first visitor sees a figure with its age). */
export const PERPS_ORDER_COST_ACTIVE_S = 15 * 60;
export const PERPS_ORDER_COST_IDLE_S = 3_600;
/** An order-cost row read more than three periods ago is `stale`; one older than two hours is left out. */
export const PERPS_ORDER_COST_STALE_AFTER_MS = 3 * PERPS_ORDER_COST_ACTIVE_S * 1000;
export const PERPS_ORDER_COST_KEEP_MS = 2 * 3_600_000;
/** The markets whose order cost is read: the largest by 24 h volume. */
export const PERPS_ORDER_COST_MARKETS = 8;
/** An hourly bucket needs this many recorded minutes to stand for the hour; below it the previous hour is shown. */
export const PERPS_ORDER_COST_MIN_MINUTES = 15;

/** The TWAP figures are worked out again this often while the Overview is open (s); nobody looking, nothing is read. */
export const PERPS_TWAP_ACTIVE_S = 30;
/** A TWAP view read more than five minutes ago is `stale` (the source's deep pages move once a minute). */
export const PERPS_TWAP_STALE_AFTER_MS = 5 * 60_000;
