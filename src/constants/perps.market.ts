import type { PriceHistoryHours } from '../contracts/perps/market';

/**
 * Parameters of the market page of the Perpetuals section: the answer of `GET /perps/market/:id`, the price line
 * (`GET /perps/price/history`), the journal of the changes a market went through (the events tracker), and the
 * closed-trades summary read for each market. Keys carry a `v1` that is bumped when the shape of what they hold
 * changes, so a deploy never reads the old shape.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/* ---- The answer of `GET /perps/market/:id` ---- */

/** The answer of a market and window is built at most this often (ms): the large trades arrive by the second, the page asks every 15 s. */
export const MARKET_MEMO_MS = 5_000;
/** Answers kept at once for this memo: past it the oldest go, so the memory is bounded however many markets are asked. 200 x ~30 KB is 6 MB at the very most. */
export const MARKET_MEMO_MAX_ENTRIES = 200;
/** Running TWAP orders of the market listed in the answer (the largest by what is left to execute). */
export const MARKET_RUNNING_ROWS = 50;
/** The answer waits this long (ms) for the journal of the market; past it the block says it has no data and the read finishes for the next answer. */
export const MARKET_EVENTS_WAIT_MS = 1_500;
/** The moment the journal began is read again after this long (ms). */
export const MARKET_EVENTS_SINCE_MEMO_MS = 60_000;

/* ---- The price line: `GET /perps/price/history` ---- */

/** The windows a price request may ask for, in hours: a day, a week and 30 days. */
export const PRICE_HISTORY_HOURS: readonly PriceHistoryHours[] = [24, 168, 720];
export const PRICE_HISTORY_DEFAULT_HOURS: PriceHistoryHours = 168;
export const PRICE_HISTORY_STEP_MS = HOUR_MS;
/** How long a series is served before it is read again (s): a closed hour never changes, so only a new hour closing is worth a read. */
export const PRICE_HISTORY_TTL_S: Record<PriceHistoryHours, number> = { 24: 300, 168: 300, 720: 600 };
/** A copy is kept this long in Redis (s), so that a busy moment or a failed read can still serve the last one. */
export const PRICE_HISTORY_KEEP_S = 6 * 3_600;
/** A series is `stale` once its copy is older than this many of its periods and could not be read again. */
export const PRICE_HISTORY_STALE_AFTER_TTLS = 2;
/** Reads of the hourly table at once in this process, and the time limit of each statement (ms). */
export const PRICE_HISTORY_CONCURRENCY = 2;
export const PRICE_HISTORY_TIMEOUT_MS = 8_000;
export const priceHistoryKey = (market: string, hours: number): string => `perps:price:history:${market}:${hours}:v1`;

/* ---- The journal of changes (R-M2): the events tracker ---- */

/** The tracker looks at the market snapshot this often (ms). Most looks end on this process's own memory: no lock, no Redis, no query. */
export const MARKET_EVENTS_TICK_MS = 15_000;
/**
 * The last state of every market, as the tracker stored it: what a change is measured from, shared by instances and
 * kept across restarts. No expiry: a state that silently expired after a quiet month would make the next reading a
 * first run, and the changes in between would be lost.
 */
export const MARKET_EVENTS_STATE_KEY = 'perps:market-events:state:v1';
/** When the journal began (the moment the first state was stored, no expiry): a market with no event has had no change since then. */
export const MARKET_EVENTS_SINCE_KEY = 'perps:market-events:since:v1';
export const MARKET_EVENTS_LOCK = 'poll:perps-market-events';
export const MARKET_EVENTS_LOCK_TTL_S = 60;
/**
 * A market is "delisted" once it has been missing from the tradable list for this long in snapshots that were whole.
 * A single tour of the provider that misses a market, or a DEX that halts for a minute, is not a delisting.
 */
export const MARKET_EVENTS_DELIST_CONFIRM_MS = 10 * MINUTE_MS;
/** The journal of a market shows this many events, newest first. */
export const MARKET_EVENTS_LIMIT = 20;
/** The journal is read again after this long (s), by one read at a time per market and two at once in this process. It changes a few times a day. */
export const MARKET_EVENTS_TTL_S = 60;
export const MARKET_EVENTS_KEEP_S = 6 * 3_600;
export const MARKET_EVENTS_CONCURRENCY = 2;
export const MARKET_EVENTS_TIMEOUT_MS = 5_000;
export const marketEventsKey = (market: string): string => `perps:market-events:rows:${market}:v1`;
/** The width of the value columns of `perp_market_events` (the id's is `MARKET_ID_MAX_LENGTH`): a longer value would fail the whole batch. */
export const MARKET_EVENT_VALUE_MAX_LENGTH = 40;

/* ---- The closed-trades summary of each market (R-M1), off by default ---- */

/** Each market's summary is read again after this long (ms): the loop spreads the markets over it, it does not read them together. */
export const MARKET_CLOSED_EVERY_MS = 2 * HOUR_MS;
/** The loop looks for a market that is due this often (ms). */
export const MARKET_CLOSED_TICK_MS = MINUTE_MS;
/**
 * A pass reads at most this many markets, then lets the lock go. At 365 markets and 2 hours the steady rate is 3 a
 * minute; the bound only matters after a long stop, when every market is due and the first hour reads 6 a minute.
 */
export const MARKET_CLOSED_MAX_PER_PASS = 6;
/** Calls are at least this far apart (ms), so a pass is a trickle, never a burst. */
export const MARKET_CLOSED_CALL_SPACING_MS = 1_000;
/** A market whose read failed is left alone this long (ms), doubled for each failure in a row up to the maximum. */
export const MARKET_CLOSED_FAILED_RETRY_MS = 10 * MINUTE_MS;
export const MARKET_CLOSED_FAILED_RETRY_MAX_MS = 2 * HOUR_MS;
/** This many failures in a row end a pass: the provider is down, the next tick tries again. */
export const MARKET_CLOSED_MAX_CONSECUTIVE_FAILURES = 3;
export const MARKET_CLOSED_LOCK = 'poll:perps-market-closed';
export const MARKET_CLOSED_LOCK_TTL_S = 120;
/** A summary older than three periods is `stale`. */
export const MARKET_CLOSED_STALE_AFTER_MS = 3 * MARKET_CLOSED_EVERY_MS;
/** A summary is kept this long (s): a failed read or a stopped loop still shows the last one, with its time. */
export const MARKET_CLOSED_KEEP_S = 24 * 3_600;
/** The summaries are one Redis key a market, so a request reads its own market only and the key space is the registry. */
export const marketClosedKey = (market: string): string => `perps:market:closed:${market}:v1`;
