/**
 * Parameters of the Priority fees Overview (`GET /priority-fees/overview`): one copy per input, kept in Redis with the
 * time it was read, renewed when a request finds it older than its cadence (the request does not wait for the renewal,
 * except for an input that has no copy at all). A copy older than three cadences is `stale`.
 */

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

export type PriorityFeesInput = 'series24h' | 'window7d' | 'daily' | 'candles' | 'payers24h' | 'payers7d' | 'fills' | 'gossipLive' | 'gossipHistory';

/** How often each input is read again (ms). The 24 hour series follows the cache of `GET /market/priority-fees/series` (5 min). */
export const PRIORITY_FEES_CADENCE_MS: Record<PriorityFeesInput, number> = {
  series24h: 5 * MINUTE_MS,
  window7d: 15 * MINUTE_MS,
  daily: HOUR_MS,
  candles: HOUR_MS,
  payers24h: 5 * MINUTE_MS,
  payers7d: 15 * MINUTE_MS,
  fills: MINUTE_MS,
  gossipLive: 20 * SECOND_MS,
  gossipHistory: 3 * MINUTE_MS,
};

/** A copy older than this many cadences is `stale`. */
export const PRIORITY_FEES_STALE_CADENCES = 3;

/** The Redis key of the copy of an input. */
export const priorityFeesCopyKey = (input: PriorityFeesInput): string => `priority-fees:overview:${input}:v1`;

/** A copy outlives a long outage of its source this long (s): past it the block says there is no copy. */
export const PRIORITY_FEES_COPY_TTL_S = 2 * 24 * 60 * 60;

/** A request that finds no copy at all waits this long (ms) for the first read before answering without it. */
export const PRIORITY_FEES_FIRST_READ_WAIT_MS = 8 * SECOND_MS;

/** The serialized answer is built again at most this often (ms). */
export const PRIORITY_FEES_OVERVIEW_MEMO_MS = 10 * SECOND_MS;

/** Payers ranked (the most the data indexer serves in one read). */
export const PRIORITY_FEES_PAYERS_LIMIT = 100;
/** Last fills that paid a priority fee. */
export const PRIORITY_FEES_FILLS_LIMIT = 50;

/** Gossip history: the window the page shows, the rows of one page of the read, the most pages one renewal reads. */
export const PRIORITY_FEES_GOSSIP_WINDOW_MS = 24 * HOUR_MS;
export const PRIORITY_FEES_GOSSIP_PAGE_ROWS = 1_000;
export const PRIORITY_FEES_GOSSIP_MAX_PAGES = 8;
/** A renewal reads again from this long before the last reading kept, so a late row of the source is not missed. */
export const PRIORITY_FEES_GOSSIP_OVERLAP_MS = 10 * MINUTE_MS;
/** Auctions over listed newest first, and IPs listed. */
export const PRIORITY_FEES_GOSSIP_RECENT = 60;
export const PRIORITY_FEES_GOSSIP_WINNERS = 20;
/** The floor of a gossip auction, HYPE (Hyperliquid docs, priority fees). */
export const PRIORITY_FEES_GOSSIP_FLOOR = 0.1;
/** An auction starts at this many times the previous winning price of its slot (same page of the docs). */
export const PRIORITY_FEES_GOSSIP_RESET = 10;

/**
 * Daily candles read for the HYPE close and the BTC range: from the first day the daily series serves, 13 Apr 2026. A fixed
 * day, not a number of days back: a sliding window ends up leaving the first days without a close, and the total in dollars with them.
 */
export const PRIORITY_FEES_CANDLES_FROM_MS = Date.UTC(2026, 3, 13);
/** HYPE spot on Hyperliquid (`@107`) and the BTC perpetual. */
export const PRIORITY_FEES_HYPE_SPOT = '@107';
export const PRIORITY_FEES_BTC = 'BTC';

/**
 * The record of what each gossip auction burned (`priorityFees.gossip-record.ts`). A price is read from the next auction of the
 * slot, so one read an auction is enough: at the first look this long after it began that finds a minute with the place for it
 * (`history.minute.ts`). A row is kept 400 days, like the hourly ones.
 */
export const GOSSIP_RECORD_TICK_MS = 5 * SECOND_MS;
export const GOSSIP_RECORD_AFTER_START_MS = 10 * SECOND_MS;
/** A read that has waited for an auction is in the log: that auction is lost. */
export const GOSSIP_RECORD_QUIET_MS = 3 * MINUTE_MS;
export const GOSSIP_RECORD_LOCK = 'poll:priority-fees:gossip-record';
export const GOSSIP_RECORD_LOCK_TTL_S = 60;
