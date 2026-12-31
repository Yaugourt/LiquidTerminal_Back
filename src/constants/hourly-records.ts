/** The hourly records made from copies the process already holds (`hourly.recorder.ts`): looked at this often, the last read of the hour stays. */
export const HOURLY_RECORD_EVERY_MS = 10 * 60_000;
export const HOURLY_RECORD_KEEP_DAYS = 400;
/** Between two deletions of the rows past that. */
export const HOURLY_RECORD_CLEAN_EVERY_MS = 24 * 60 * 60_000;
export const HOURLY_RECORD_LOCK_TTL_S = 60;
export const SPOT_BOOK_HOURLY_LOCK = 'poll:spot:book-hourly';
export const HIP4_MID_HOURLY_LOCK = 'poll:hip4:mid-hourly';
export const STABLE_FLOW_HOURLY_LOCK = 'poll:stable:flow-hourly';
/**
 * What the reads of Hyperliquid made for the history, the HIP-4 results (`history.minute.ts`) and the Spot order books may weigh together in any minute.
 * On paper: 855 + 40, and 2 more for a pair that enters the books in it, 897 for a rule of 900 (docs/DATA_BUDGET.md section 4.1).
 */
export const HISTORY_MINUTE_MAX_WEIGHT = 40;
/**
 * How long the HIP-4 results wait for a history read that found the minute taken by them, and everything else for the daily read
 * that found no place: the minute, and one look. A reader that waits must therefore look every few seconds.
 */
export const HISTORY_WANTED_MS = 65_000;
