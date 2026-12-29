/*
 * "Where do the stops wait?" (`GET /perps/stop-book`): the untriggered stop orders of three markets by price level, read
 * through HypeDexer's `/info` relay (type `tpslBook`), a paid read behind `PERPS_STOP_BOOK_ENABLED` (DATA_BUDGET BK-P-117).
 *
 * A call costs 2 credits + 1 per 10 price levels of the answer (HypeDexer's docs). How many levels a market has is TO BE
 * MEASURED, and the request has no limit on it: so nothing is read until the owner has measured one call and declared the
 * most it may cost (`PERPS_STOP_BOOK_CREDITS_PER_CALL`). That most is set aside before each call.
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
/** Orders placed in the last days that are asked for: the provider asks to keep it small, the answer grows with it. */
export const STOP_BOOK_LOOKBACK_DAYS = 7;
/** Price levels: each 1 % of the price wide, centred on it, up to 20 % away on each side. */
export const STOP_BOOK_STEP = 0.01;
export const STOP_BOOK_STEPS_EACH_SIDE = 20;
/** The price the levels are counted from is not older than this. */
export const STOP_BOOK_PRICE_MAX_AGE_MS = 2 * 60_000;
/** Past two periods and an hour, a book is old. */
export const STOP_BOOK_STALE_MS = 13 * HOUR_MS;
export const STOP_BOOK_MEMO_MS = 30_000;
