/*
 * The Vaults section (`GET /vaults/*`): the cadence of each read, its bounds, and the thresholds the pages use.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export const HLP_ADDRESS = '0xdfc24b077bc1425ad1dea75bcb6f8158e10df303';

/* Copies written by the two pollers that already read these sources */

/** The whole `vaultDetails` answer of HLP, kept by its poller once a minute at most. */
export const HLP_DETAILS_KEY = 'vaults:section:hlp:v1';
export const HLP_DETAILS_STORE_MS = 50_000;

/* Copies renewed by the request that needs them, in the background. Nobody looking: no read. */

/** A copy older than its cadence is renewed; past its limit its block is `stale`. */
export interface Cadence {
  everyMs: number;
  staleMs: number;
}
const every = (minutes: number, staleMinutes = minutes * 3): Cadence => ({ everyMs: minutes * MINUTE_MS, staleMs: staleMinutes * MINUTE_MS });
/** The pollers' copies: never renewed by a request. */
export const LIST_CADENCE = every(0.5, 5);
export const HLP_CADENCE = every(1, 5);
/** The list file itself is written by Hyperliquid on its own clock (28 minutes old when read on 2026-12-22). */
export const LIST_FILE_STALE_MS = 3 * HOUR_MS;
export const INNER_CADENCE = every(10);
export const ACCOUNTS_CADENCE = every(1, 5);
export const EARN_CADENCE = every(5);
export const HLP_LEDGER_CADENCE = every(2, 10);
export const VISIT_DETAIL_CADENCE = every(5);
export const VISIT_ACCOUNT_CADENCE = every(1, 5);
export const VISIT_LEDGER_CADENCE = every(5);

export const HLP_COPY_TTL_S = 7 * 86_400;
/** The copies of one vault: any valid address of the list can ask for them, so they do not stay. */
export const VISIT_COPY_TTL_S = 6 * 3_600;
export const copyKey = (name: 'inner' | 'accounts' | 'earn' | 'hlpLedger'): string => `vaults:section:${name}:v1`;
export const vaultKey = (name: 'detail' | 'account' | 'ledger', address: string): string => `vaults:section:${name}:${address}:v1`;

/** How long a request waits for an input that has no copy, or one past its limit. */
export const FIRST_READ_WAIT_MS = 8_000;
/** After a failed read, the next try waits this long; after one refused for want of weight, less. */
export const RETRY_AFTER_MS = 30_000;
export const RETRY_REFUSED_MS = 10_000;
/** How long one serialized answer is reused. */
export const PAGE_MEMO_MS = 10_000;

/* The ledger */

/** Hyperliquid answers 2,000 rows at most, oldest first. */
export const LEDGER_PAGE_ROWS = 2_000;
export const HLP_LEDGER_MAX_PAGES = 10;
export const VISIT_LEDGER_MAX_PAGES = 3;
/** Longer than the longest 30 day window seen (its first point can be 31 days old). */
export const LEDGER_KEEP_MS = 33 * DAY_MS;
export const LEDGER_EVENTS_SHOWN = 100;
export const TOP_WITHDRAWERS = 8;

/* The vaults by opening quarter */

/** An open vault worth less than this is told apart: it is open in name, with next to nothing in it. */
export const COHORT_FLOOR_USD = 1_000;

/* The vaults read one by one */

/** The open user vaults worth this or more are read one by one, once an hour. */
export const READ_FLOOR_USD = 100_000;
export const READ_EVERY_MS = HOUR_MS;
/** The loop reads ONE vault a tick at most: 40 weight a minute, 120 vaults an hour. */
export const READ_TICK_MS = 30_000;
/** Looks a tick is made of: while a vault was never read each one asks for it, in the place of the catch-up reads, which sets the pace. */
export const READ_LOOKS_A_TICK = 3;
/** After a failed read of a vault, the loop leaves it aside this long. */
export const READ_RETRY_MS = 10 * MINUTE_MS;
/** A reading gives the one value and the one gain of its vault while it is no older than this. */
export const READ_STALE_MS = 3 * HOUR_MS;
/** A reading older than this is forgotten. */
export const READ_KEEP_MS = DAY_MS;
export const READINGS_KEY = 'vaults:section:readings:v1';
export const READ_LOCK = 'lock:vaults:read';
export const READ_LOCK_TTL_S = 60;

/** Weight a minute that visits to the pages of single vaults may spend, the whole process together. */
export const VISIT_WEIGHT_PER_MINUTE = 200;

/* Thresholds of the pages */

export const LARGE_FLOOR_USD = 10_000;
/** A flow or a gain under this is rounding, not a movement. */
export const MOVEMENT_FLOOR_USD = 0.5;
/** Two readings of one amount that differ by less than this are the same. */
export const GAP_FLOOR_USD = 5;
/** Leaders with several vaults are listed from this value, all their open vaults together. */
export const LEADER_FLOOR_USD = 1_000;
/** A leader must hold 5 % of the vault: at 5.5 % or less, the vault is at that minimum. */
export const LEADER_MINIMUM_SHARE = 0.055;
/** Hyperliquid documentation: 4 days for HLP, 1 day for user vaults. */
export const LOCKUP_DAYS = { hlp: 4, user: 1 } as const;
export const DESCRIPTION_MAX_CHARS = 600;
/** The listed depositors are the whole list when their balances add up to the vault, to this share of it. */
export const COMPLETE_LIST_TOLERANCE = 0.0005;

export const POSITIONS_SHOWN = 50;
export const SAME_LEADER_SHOWN = 50;
export const TABLE_DEFAULT_LIMIT = 20;
export const TABLE_MAX_LIMIT = 100;
export const TABLE_MAX_PAGE = 1_000;
