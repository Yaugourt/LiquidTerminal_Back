/** The copies the spot poller keeps: `[spotMeta, contexts]` and the time of its last write. */
export const DAT_SPOT_KEY = 'spot:raw_data';
export const DAT_SPOT_AT_KEY = 'spot:raw_data:updated_at';
/** The HYPE/USDC pair, whose context gives the price and both supplies. */
export const DAT_HYPE_COIN = '@107';

/** One answer per process and per 15 seconds (`docs/DATA_BUDGET.md` BK-R-160). */
export const DAT_MEMO_MS = 15_000;
/** How long the page waits for the daily closes when no copy exists yet. Past it the statements go out, and the next answer has them. */
export const DAT_CLOSES_WAIT_MS = 3_000;
/** The poller writes at least every minute: past five, the price is said to be old. */
export const DAT_MARKET_STALE_MS = 300_000;
/** A statement older than this carries a mark: a quarter and the time to publish it. */
export const DAT_OLD_AFTER_DAYS = 100;
