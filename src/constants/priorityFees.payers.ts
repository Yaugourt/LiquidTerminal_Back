/*
 * Who paid the priority fees of each day (`GET /priority-fees/payers/daily`): when the ranking of a day is taken, and what
 * a day needs to be compared. The data indexer ranks the last 24 hours only, with no start and no end: a day that was not
 * taken just after its end cannot be read again.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const PAYERS_DAY_TICK_MS = 2 * MINUTE_MS;
export const PAYERS_DAY_LOCK = 'lock:priority-fees:payers-day';
export const PAYERS_DAY_LOCK_TTL_S = 120;
/** The tries of the paid read. No expiry. */
export const PAYERS_DAY_TRIES_KEY = 'priority-fees:payers-day:tries:v1';

/** A ranking read in the first hour of a UTC day is the one of the day before: the later it is read, the more of that day it misses. */
export const PAYERS_DAY_UNTIL_MS = HOUR_MS;
/** The copy the Overview renews while somebody looks at it is waited for this long: with one, the day costs nothing. */
export const PAYERS_DAY_FREE_FIRST_MS = 10 * MINUTE_MS;
/** Then the paid read, 12 credits (2 and 1 per 10 of the 100 rows): one a day, three tries at most when it fails. */
export const PAYERS_DAY_TRIES = { perDay: 3, retryMs: 10 * MINUTE_MS } as const;

/** Days shown, and the days before each one its addresses are compared with. */
export const PAYERS_DAYS_SHOWN = 90;
export const PAYERS_COMPARED_DAYS = 30;
/** Under this many stored days before it, "new" would only say that we just started: null. */
export const PAYERS_COMPARED_MIN = 7;
export const PAYERS_TOP = 10;

export const PAYERS_DAYS_MEMO_MS = 5 * MINUTE_MS;
export const PAYERS_DAYS_TIMEOUT_MS = 5_000;
/** One ranking a day: past two of them the last one is old. */
export const PAYERS_STALE_MS = 50 * HOUR_MS;
