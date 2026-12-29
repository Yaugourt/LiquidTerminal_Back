/*
 * The daily record of HLP (`GET /vaults/hlp/daily`): when it is made, what its paid half costs at most
 * (`VAULTS_HLP_DAILY_ENABLED`), and what a day needs to be drawn.
 */

const HOUR_MS = 3_600_000;

/** One key with no expiry: the days read, and the tries of the paid read. */
export const HLP_DAILY_KEY = 'vaults:hlp-daily:v1';
export const HLP_DAILY_LOCK = 'lock:vaults:hlp-daily';
export const HLP_DAILY_LOCK_TTL_S = 120;
export const HLP_DAILY_TICK_MS = 10 * 60_000;
/** The day before is recorded once a UTC day, from this long after midnight on. */
export const HLP_DAILY_AFTER_MS = HOUR_MS;

/** Days asked the first time: 2 + 90 / 10 = 11 credits, once. */
export const HLP_DAILY_FIRST_ROWS = 90;
/** Days asked each day after: one block of ten rows, 3 credits. It covers a source up to nine days late. */
export const HLP_DAILY_ROWS = 10;
/** A failed call is not billed, and is tried again after this long, this many tries a UTC day at most. */
export const HLP_DAILY_TRIES = { perDay: 3, retryMs: 30 * 60_000 } as const;
/** What the provider bills for an answer of `rows` rows. */
export const hlpDailyCredits = (rows: number): number => 2 + Math.ceil(rows / 10);

/** Days kept. */
export const HLP_DAILY_KEEP_DAYS = 400;
/** The figures of a day are of the time since the last reading of the day before: outside these bounds that is not a day. */
export const HLP_DAY_MIN_MS = 16 * HOUR_MS;
export const HLP_DAY_MAX_MS = 32 * HOUR_MS;
/** Hours of a day that may hold no liquidation at all: with more, our table was not being filled and the day is left out. */
export const HLP_DAY_EMPTY_HOURS = 2;
/** The days with most liquidations are the top quarter, compared with the others from this many days on. */
export const HLP_COMPARE_MIN_DAYS = 20;
/** The record is made once a day: past two of them, it is old. */
export const HLP_DAILY_STALE_MS = 50 * HOUR_MS;
