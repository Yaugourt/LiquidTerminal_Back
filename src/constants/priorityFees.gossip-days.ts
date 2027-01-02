/*
 * What the gossip auctions burned each day (`GET /priority-fees/gossip/daily`), added up from the auctions recorded in
 * `gossip_auction` (`priorityFees.gossip-record.ts`). Only our own table is read.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** An auction lasts 180 seconds and the next one follows at once (Hyperliquid docs, priority fees): 480 a UTC day on each slot. */
export const GOSSIP_AUCTIONS_A_DAY = 480;
export const GOSSIP_DAYS_SHOWN = 90;
/** Under this part of its auctions recorded, the burn of a day is too low to be compared: the day of the first record, an outage. */
export const GOSSIP_DAY_WHOLE = 0.9;

/** A day is added once a day. */
export const GOSSIP_DAYS_MEMO_MS = 10 * MINUTE_MS;
export const GOSSIP_DAYS_RETRY_MS = MINUTE_MS;
export const GOSSIP_DAYS_TIMEOUT_MS = 5_000;
/** The last auction of a closed day is read just after midnight: past two days of it the record has stopped. */
export const GOSSIP_DAYS_STALE_MS = 50 * HOUR_MS;
