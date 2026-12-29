/** The hourly records made from copies the process already holds (`hourly.recorder.ts`): looked at this often, the last read of the hour stays. */
export const HOURLY_RECORD_EVERY_MS = 10 * 60_000;
export const HOURLY_RECORD_KEEP_DAYS = 400;
/** Between two deletions of the rows past that. */
export const HOURLY_RECORD_CLEAN_EVERY_MS = 24 * 60 * 60_000;
export const HOURLY_RECORD_LOCK_TTL_S = 60;
export const SPOT_BOOK_HOURLY_LOCK = 'poll:spot:book-hourly';
export const HIP4_MID_HOURLY_LOCK = 'poll:hip4:mid-hourly';

/* The reads of the two tables: `GET /spot/book-hours` and `GET /hip4/odds-moves`. */

/** A read a visitor may be waiting for ends after this long (ms). */
export const HOURLY_READ_TIMEOUT_MS = 8_000;

/** The pairs compared hour by hour: the most traded of those whose books are read. */
export const SPOT_BOOK_HOURS_PAIRS = 6;
/** Under this many full days no hour is named and no curve is given. */
export const SPOT_BOOK_HOURS_MIN_DAYS = 14;
/** A closed UTC day is full when at least this many of its hours have a row. */
export const SPOT_BOOK_HOURS_MIN_HOURS_A_DAY = 20;
/** An hour of the day has a point when it has a cost on at least this share of the full days. */
export const SPOT_BOOK_HOURS_MIN_HOUR_SHARE = 0.8;
/**
 * The gap between the cheapest and the dearest hour must pass the usual spread between days, times
 * max(1, this / sqrt(days)). The extremes of 24 medians of few days differ by about one spread from noise alone: on
 * simulated books with no pattern, the spread alone names an hour in more than half of the draws at 14 days, this
 * rule in 2% of them. From 36 days it is the spread alone.
 */
export const SPOT_BOOK_HOURS_FEW_DAYS_FACTOR = 6;
/** And be at least this many basis points: with a book that never changes the spread between days is nothing. */
export const SPOT_BOOK_HOURS_MIN_GAP_BP = 0.5;
export const SPOT_BOOK_HOURS_KEY = 'spot:book-hours:v1';
/** Only closed days are read: the answer changes once a day, an hour of delay after midnight is enough (s). */
export const SPOT_BOOK_HOURS_TTL_S = 60 * 60;
export const SPOT_BOOK_HOURS_KEEP_S = 24 * 60 * 60;

/** The windows of the odds that moved, in hours. */
export const HIP4_ODDS_WINDOW_HOURS = { '24h': 24, '7d': 7 * 24 } as const;
/** An outcome is compared when its first reading is at most this many hours after the start of the window. */
export const HIP4_ODDS_START_SLACK_HOURS = { '24h': 3, '7d': 24 } as const;
export const HIP4_ODDS_LINES = 6;
/** A move under one point is not a move. */
export const HIP4_ODDS_MIN_MOVE = 0.01;
/** The open outcomes one read is asked about, at most (about 460 are quoted today). */
export const HIP4_ODDS_MAX_OUTCOMES = 5_000;
export const HIP4_ODDS_KEY = 'hip4:odds-moves:v1';
export const HIP4_ODDS_TTL_S = 10 * 60;
export const HIP4_ODDS_KEEP_S = 6 * 60 * 60;
