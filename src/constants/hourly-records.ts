/** The hourly records made from copies the process already holds (`hourly.recorder.ts`): looked at this often, the last read of the hour stays. */
export const HOURLY_RECORD_EVERY_MS = 10 * 60_000;
export const HOURLY_RECORD_KEEP_DAYS = 400;
/** Between two deletions of the rows past that. */
export const HOURLY_RECORD_CLEAN_EVERY_MS = 24 * 60 * 60_000;
export const HOURLY_RECORD_LOCK_TTL_S = 60;
export const SPOT_BOOK_HOURLY_LOCK = 'poll:spot:book-hourly';
export const HIP4_MID_HOURLY_LOCK = 'poll:hip4:mid-hourly';
export const STABLE_FLOW_HOURLY_LOCK = 'poll:stable:flow-hourly';
