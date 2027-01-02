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
 * What the reads of Hyperliquid made for the history, the HIP-4 results and the Spot order books may weigh together in any 60 seconds
 * (`history.minute.ts`, which each of them asks). On paper: 855 + 40, for a rule of 900 (docs/DATA_BUDGET.md section 4.1).
 */
export const HISTORY_MINUTE_MAX_WEIGHT = 40;
/**
 * How long the shared place is kept for a read that was refused, from those that go after it (`PLACE_ORDER`): the minute, and one
 * look. A reader that waits must therefore look every few seconds.
 */
export const HISTORY_WANTED_MS = 65_000;
/**
 * How often a recorder that reads upstream looks while its read is due. The place is open for a few seconds at a time on a busy
 * backend: a look every 10 minutes never met it (nothing stored in the two runs of 28 minutes of 2026-12-31).
 */
export const PLACE_LOOK_MS = 5_000;
/** A HIP-4 result that found no place beside the books for this long has the next one, like the records: 288 a day at least, for about 200 that leave the list. */
export const RESULT_TURN_MS = 5 * 60_000;
