/*
 * "Does 70% happen 70% of the time?" (`GET /hip4/calibration`): the odds of each settled HIP-4 outcome one hour before its
 * close, against how it settled. The odds are a paid read, behind `HIP4_CALIBRATION_ENABLED` (DATA_BUDGET BK-P-116).
 */

const HOUR_MS = 3_600_000;

/** One key with no expiry: what was read of each outcome, and the tries. Deleting it makes the past be read, and paid, again. */
export const HIP4_CALIBRATION_KEY = 'hip4:calibration:v1';
export const HIP4_CALIBRATION_LOCK = 'lock:hip4:calibration';
export const HIP4_CALIBRATION_LOCK_TTL_S = 120;
export const HIP4_CALIBRATION_TICK_MS = 60_000;

/** The odds are read this long before the closing time. */
export const HIP4_CALIBRATION_MARK_MS = HOUR_MS;
/** A last trade older than this at that moment gives no odds: the outcome is left out and counted. */
export const HIP4_CALIBRATION_LOOKBACK_MS = HOUR_MS;
/** Rows asked a call: the pricing rule bills 1 to 10 rows the same 3 credits, and ten rows show the order they come in. */
export const HIP4_CALIBRATION_PAGE = 10;
/** Calls a tick at most, one after the other. */
export const HIP4_CALIBRATION_PER_TICK = 10;
/** Calls a UTC day at most, and the wait after a failed one: 1,200 x 3 = 3,600 credits a day at most. */
export const HIP4_CALIBRATION_TRIES = { perDay: 1_200, retryMs: 10 * 60_000 } as const;
/** Calls one outcome may take, ever, when they fail. */
export const HIP4_CALIBRATION_ATTEMPTS = 3;
/** Answers refused one after the other before the paid read stops for good. */
export const HIP4_CALIBRATION_REFUSALS_STOP = 5;
/**
 * Outcomes read with no trade and not one with odds, before the paid read stops for good: a route that ignores a
 * parameter would answer empty for all, and every one would be paid for nothing.
 */
export const HIP4_CALIBRATION_EMPTY_STOP = 30;

export const HIP4_CALIBRATION_BUCKETS = 10;
/** A group of odds with fewer questions is not a firm point. */
export const HIP4_CALIBRATION_MIN_PER_POINT = 20;
/** Outcomes are waiting and nothing was read for this long: the figures are old. */
export const HIP4_CALIBRATION_STALE_MS = 48 * HOUR_MS;
export const HIP4_CALIBRATION_MEMO_MS = 30_000;
