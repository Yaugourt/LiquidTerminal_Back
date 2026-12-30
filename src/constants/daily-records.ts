/** The daily records (`daily.recorder.ts`): one row a UTC day of something no upstream gives the past of. Looked at this often. */
export const DAILY_RECORD_EVERY_MS = 10 * 60_000;
/** Three years: a few rows a day, and a lost day cannot be read again. */
export const DAILY_RECORD_KEEP_DAYS = 1_100;
export const DAILY_RECORD_LOCK_TTL_S = 60;
export const HYPE_SUPPLY_DAY_LOCK = 'poll:hype:supply-day';
export const HYPE_HOLDER_DAY_LOCK = 'poll:hype:holder-day';
export const VALIDATOR_QUEUE_DAY_LOCK = 'poll:validators:queue-day';
export const VAULT_TOTAL_DAY_LOCK = 'poll:vaults:total-day';
