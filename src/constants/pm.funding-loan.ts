/*
 * A HYPE short's funding against the USDC loan (`PM_FUNDING_VS_LOAN_ENABLED`, `GET /portfolio-margin/funding-vs-loan`):
 * what is read, when, and what a day needs to be drawn.
 */

const HOUR_MS = 3_600_000;

export const FUNDING_LOAN_COIN = 'HYPE';
/** USDC, by the index of its reserve. */
export const FUNDING_LOAN_TOKEN = { index: 0, name: 'USDC' } as const;
/** The relay keeps the reserve's history since this day: the funding is read from the same one. */
export const FUNDING_LOAN_FROM = Date.UTC(2026, 8, 23);

/** One key with no expiry: the hourly rates read, and the tries of the paid read. */
export const FUNDING_LOAN_KEY = 'pm:funding-loan:v1';
export const FUNDING_LOAN_LOCK = 'lock:pm:funding-loan';
export const FUNDING_LOAN_LOCK_TTL_S = 120;
export const FUNDING_LOAN_TICK_MS = 5 * 60_000;

/** Hourly payments one call reads: Hyperliquid answers 500 rows at most. */
export const FUNDING_LOAN_CHUNK_HOURS = 480;
/** The past is read once, five calls at most (100 days): 15 credits. */
export const FUNDING_LOAN_FIRST_DAYS = 100;
/** Then one call per part of the UTC day: 6 calls, 18 credits a day. The parts start 5 minutes late, once the payment of the hour is made. */
export const FUNDING_LOAN_EVERY_MS = 4 * HOUR_MS;
export const FUNDING_LOAN_OFFSET_MS = 5 * 60_000;
/** More hours missing than this: the past is still being read, one call a tick. */
export const FUNDING_LOAN_BEHIND_HOURS = 24;
/** Tries a UTC day, failed ones included: the five of the past and the six of the day. A failed one waits. */
export const FUNDING_LOAN_TRIES = { perDay: 11, retryMs: 30 * 60_000 } as const;
/** Days kept. */
export const FUNDING_LOAN_KEEP_DAYS = 400;

export const HOURS_A_YEAR = 24 * 365;
/** Payments a closed day needs, of 24, and readings of the loan's rate, of 6. Under that the day is left empty. */
export const FUNDING_LOAN_MIN_HOURS = 20;
export const FUNDING_LOAN_MIN_SAMPLES = 5;
/** The funding is read every 4 hours: past three of those it is old. */
export const FUNDING_LOAN_STALE_MS = 12 * HOUR_MS;
/** The loan's rate is asked again at most once an hour (the page's own history panel keeps the same copy 5 minutes). */
export const FUNDING_LOAN_RATE_EVERY_MS = HOUR_MS;
export const FUNDING_LOAN_RATE_STALE_MS = 3 * HOUR_MS;
