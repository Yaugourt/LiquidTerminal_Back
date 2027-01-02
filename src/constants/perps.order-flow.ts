/**
 * Limits, keys and cadences of the Order flow tab of the Perpetuals section (the large-fills ring, its Redis
 * copy and gap-fill, the two slow reads). The `v1` of a key is bumped when the shape of what it holds changes.
 */

/* ---- The large-fills ring (R-OF1) ---- */

/** The size classes the page offers, in dollars of one trade. The smallest is the ring's floor: nothing below it is kept. */
export const ORDER_FLOW_FLOORS_USD = [100_000, 500_000, 1_000_000] as const;
export const ORDER_FLOW_FLOOR_USD = ORDER_FLOW_FLOORS_USD[0];
/** From this size a trade is also copied to Redis and asked again from the provider on a (re)connect: the "large" classes. */
export const ORDER_FLOW_LARGE_FLOOR_USD = ORDER_FLOW_FLOORS_USD[1];

/** The ring holds at most this many trades (one row per trade id), whatever the clock says. */
export const ORDER_FLOW_RING_ROW_CAP = 30_000;
/** ... and nothing older than this (ms). */
export const ORDER_FLOW_RING_KEEP_MS = 24 * 3_600_000;
/** The windows the page offers (ms). */
export const ORDER_FLOW_WINDOWS_MS = { '1h': 3_600_000, '24h': 24 * 3_600_000 } as const;
export const ORDER_FLOW_DEFAULT_WINDOW = '24h';
/** Rows of the "newest" list of a class. */
export const ORDER_FLOW_NEWEST_ROWS = 50;
/** Coins of the "top coins" list of a class. */
export const ORDER_FLOW_TOP_COINS = 10;

/* ---- The Redis copy of the large classes ---- */

export const ORDER_FLOW_FILLS_KEY = 'perps:orderflow:fills:v1';
/** The copy is written at most this often, and only when the large classes changed. The gap-fill reaches back 77 minutes at these sizes, so a copy a few minutes old loses nothing. */
export const ORDER_FLOW_COPY_EVERY_MS = 5 * 60_000;
/** The copy holds at most this many trades (about 220 bytes each). */
export const ORDER_FLOW_COPY_ROW_CAP = 5_000;
/** The copy outlives the ring's own span by an hour (s). */
export const ORDER_FLOW_COPY_REDIS_TTL_S = 25 * 3_600;

/* ---- The gap-fill (REST page of recent large fills) ---- */

/** Rows asked of one gap-fill page (the provider's list is cut here). */
export const ORDER_FLOW_GAP_FILL_LIMIT = 200;
/** A gap-fill is made at most this often, however often the socket flaps (22 credits a page, two pages a time). */
export const ORDER_FLOW_GAP_FILL_MIN_INTERVAL_MS = 10 * 60_000;
/** A hole this short before a span's end is counted as no hole: the same margin the live TWAP book uses for a lost end. */
export const ORDER_FLOW_SPAN_MARGIN_MS = 60_000;

/* ---- The slow reads ---- */

export const ORDER_FLOW_CLOSED_KEY = 'perps:orderflow:closed:v1';
export const ORDER_FLOW_PNL_KEY = 'perps:orderflow:pnl:v1';
export const ORDER_FLOW_CLOSED_LOCK = 'poll:perps-orderflow:closed';
export const ORDER_FLOW_PNL_LOCK = 'poll:perps-orderflow:pnl';
/** The completed-trades summary is read again this often (ms): 3 credits a window, 1,728 a day for both. */
export const ORDER_FLOW_CLOSED_EVERY_MS = 5 * 60_000;
/** The daily result of the last 10 days is read again this often (ms): a day's figure moves slowly. */
export const ORDER_FLOW_PNL_EVERY_MS = 6 * 3_600_000;
/** A copy older than three times its cadence is `stale`. */
export const ORDER_FLOW_CLOSED_STALE_AFTER_MS = 3 * ORDER_FLOW_CLOSED_EVERY_MS;
export const ORDER_FLOW_PNL_STALE_AFTER_MS = 3 * ORDER_FLOW_PNL_EVERY_MS;
/** The copies outlive a missed pass (s). */
export const ORDER_FLOW_CLOSED_REDIS_TTL_S = 6 * 3_600;
export const ORDER_FLOW_PNL_REDIS_TTL_S = 48 * 3_600;
/** An average duration above this is not a duration of a closed trade (the provider's all-time figure was 391 years): it is left out (s). */
export const ORDER_FLOW_MAX_DURATION_S = 366 * 86_400;

/* ---- The answer ---- */

/** The answer is built at most this often per window (ms): the running orders drain by the second, the page asks every 15 s. */
export const ORDER_FLOW_MEMO_MS = 5_000;
/** Running orders listed (the largest by what is left to execute). */
export const ORDER_FLOW_RUNNING_ROWS = 50;
/** Running orders the TWAP view keeps (newest first); a day with more is flagged. */
export const ORDER_FLOW_TWAP_ORDERS_CAP = 1_500;
/** A live feed that has been down this long makes the fills block `stale` (ms). */
export const ORDER_FLOW_FEED_STALE_AFTER_MS = 5 * 60_000;
