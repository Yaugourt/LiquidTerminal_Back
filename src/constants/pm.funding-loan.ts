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

/** One key with no expiry: the hourly rates read, the tries of the paid read, and the loan's rate of each closed day. */
export const FUNDING_LOAN_KEY = 'pm:funding-loan:v1';
export const FUNDING_LOAN_LOCK = 'lock:pm:funding-loan';
export const FUNDING_LOAN_LOCK_TTL_S = 120;
export const FUNDING_LOAN_TICK_MS = 5 * 60_000;

/** Hourly payments one call reads: Hyperliquid answers 500 rows at most. */
export const FUNDING_LOAN_CHUNK_HOURS = 480;
/** The past is read once, five calls at most (100 days): 15 credits. */
export const FUNDING_LOAN_FIRST_DAYS = 100;
/** Then one call a UTC day for the day before, 3 credits, from 5 minutes after midnight on: its last payment is made at midnight. */
export const FUNDING_LOAN_OFFSET_MS = 5 * 60_000;
/** Tries a UTC day, failed ones included: the five of the past and one more. A failed one waits. */
export const FUNDING_LOAN_TRIES = { perDay: 6, retryMs: 30 * 60_000 } as const;
/** Days kept. */
export const FUNDING_LOAN_KEEP_DAYS = 400;

export const HOURS_A_YEAR = 24 * 365;
/** Payments a closed day needs, of 24, and readings of the loan's rate, of 6. Under that the day is left empty. */
export const FUNDING_LOAN_MIN_HOURS = 20;
export const FUNDING_LOAN_MIN_SAMPLES = 5;
/** Both rates are of closed days, read once a day: past two of them a reading is old. */
export const FUNDING_LOAN_STALE_MS = 50 * HOUR_MS;
