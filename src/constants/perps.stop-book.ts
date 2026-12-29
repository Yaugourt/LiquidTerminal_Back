/*
 * "Where do the stops wait?" (`GET /perps/stop-book`): the untriggered stop orders of three markets by price level, read
 * through HypeDexer's `/info` relay (type `tpslBook`), a paid read behind `PERPS_STOP_BOOK_ENABLED` (DATA_BUDGET BK-P-117).
 *
 * The cost of one call is TO BE MEASURED: between the relay's flat 3 credits and 2 + ceil(rows / 10), so between 36 and
 * 3,624 credits a day for 12 calls if an answer holds 3,000 rows at most. A list of single orders can hold far more rows,
 * which is why the day has a credit ceiling of its own.
 */

const HOUR_MS = 3_600_000;

export const STOP_BOOK_COINS = ['BTC', 'ETH', 'HYPE'] as const;
export type StopBookCoin = (typeof STOP_BOOK_COINS)[number];

/** One key with no expiry: the last book of each market, the tries and the day's credits. */
export const STOP_BOOK_KEY = 'perps:stop-book:v1';
export const STOP_BOOK_LOCK = 'lock:perps:stop-book';
export const STOP_BOOK_LOCK_TTL_S = 120;
export const STOP_BOOK_TICK_MS = 5 * 60_000;
/** Each market once per UTC slot of this long (00, 06, 12 and 18 h). */
export const STOP_BOOK_SLOT_MS = 6 * HOUR_MS;
/** Calls a UTC day at most (12 are due), and the wait after a failed one. */
export const STOP_BOOK_TRIES = { perDay: 18, retryMs: 30 * 60_000 } as const;
/** Calls with no answer a UTC day at most: what a lost answer was billed cannot be counted. */
export const STOP_BOOK_UNANSWERED_PER_DAY = 3;
/** Credits counted a UTC day at most when `PERPS_STOP_BOOK_CREDITS_PER_DAY` says nothing. */
export const STOP_BOOK_DEFAULT_CREDITS_PER_DAY = 100;
/** What a relayed call is billed at least. */
export const STOP_BOOK_FLAT_CREDITS = 3;
/** Price levels: each 1 % of the price wide, centred on it, up to 20 % away on each side. */
export const STOP_BOOK_STEP = 0.01;
export const STOP_BOOK_STEPS_EACH_SIDE = 20;
/** The price the levels are counted from is not older than this. */
export const STOP_BOOK_PRICE_MAX_AGE_MS = 2 * 60_000;
/** Past two periods and an hour, a book is old. */
export const STOP_BOOK_STALE_MS = 13 * HOUR_MS;
export const STOP_BOOK_MEMO_MS = 30_000;
