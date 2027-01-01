/*
 * The Validators section (`GET /validators/*`): what it withholds, the cadence of each read, its bounds and its thresholds.
 */

const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/**
 * Validators whose name and description are not printed, by address only. Empty: every validator is shown under the name it
 * registered. An address added here is dropped when the register is read, so no answer, copy or log of this section holds it.
 */
export const WITHHELD_VALIDATORS: ReadonlySet<string> = new Set<string>([]);

/** Groups made from the registered name, never from who operates the validator. */
export const NAME_GROUPS = [{ key: 'hyper-foundation', label: 'Hyper Foundation', prefix: 'Hyper Foundation' }] as const;

/* Copies other parts of the back write */

/** The whole `validatorSummaries` answer, and when that read started (`src/clients/hyperliquid/staking/validator.ts`). */
export const REGISTER_KEY = 'staking:validators:raw_data';
export const REGISTER_AT_KEY = 'validators:section:register:at:v1';
/** `[spotMeta, assetCtxs]` of the spot poller, and the time of that read. */
export const SPOT_KEY = 'spot:raw_data';
export const SPOT_AT_KEY = 'spot:raw_data:updated_at';
export const HYPE_TOKEN_INDEX = 150;

/* Copies of this section */

/** One hash field an address: its delegations, its queue and 32 days of its history. */
export const ADDRESSES_KEY = 'validators:section:addresses:v1';
/** One hash field a validator: what it delegates to itself, and its commission lines of 30 days. */
export const OWN_KEY = 'validators:section:own:v1';
export const LIST_KEY = 'validators:section:list:v1';
export const COPIES_TTL_S = 2 * 86_400;

/* Limits after which a reading is `stale` */

export const REGISTER_STALE_MS = 5 * MINUTE_MS;
export const SPOT_STALE_MS = 5 * MINUTE_MS;
export const QUEUE_STALE_MS = 10 * MINUTE_MS;
/** The list of all stakers is written by its source about every 10 minutes. */
export const RANKING_STALE_MS = 3 * HOUR_MS;

/* The loop that reads the addresses and the validators one by one */

/** One address or one validator a tick at most. */
export const LOOP_TICK_MS = 30_000;
/** Looks a tick is made of: while an address was never read each one asks for it, in the place of the catch-up reads, which sets the pace. */
export const LOOP_LOOKS_A_TICK = 3;
export const ADDRESS_EVERY_MS = 3 * HOUR_MS;
export const OWN_EVERY_MS = HOUR_MS;
/** Commission is paid once a day: its lines are read with the own stake, this often. */
export const REWARDS_EVERY_MS = 6 * HOUR_MS;
export const ADDRESS_STALE_MS = 9 * HOUR_MS;
export const OWN_STALE_MS = 4 * HOUR_MS;
/** A reading older than this is not used any more. */
export const READING_KEEP_MS = DAY_MS;
/** After a failed read of an address, the loop leaves it aside this long. */
export const LOOP_RETRY_MS = 10 * MINUTE_MS;
/**
 * What a first reading weighs, for the place it takes (`catch-up.ts`). A staker is three reads of 20 and 1 per 20 rows of its
 * history (175 at most for 93 of the 100 on 2027-01-01, `RECORDED_LONG_HISTORIES` for the others). An own stake is one read of
 * 20. The commission lines of a validator are one read of 20 and 1 per 20 lines (up to 1,466 on 2026-12-31, 93): asked on their
 * own, so that the own stake does not wait for that much room.
 */
export const FIRST_STAKER_WEIGHT = { most: 70, least: 60 };
export const FIRST_OWN_WEIGHT = { most: 20, least: 20 };
export const FIRST_REWARDS_WEIGHT = { most: 95, least: 20 };
/**
 * The order of the first readings, each kind the largest first: this many own stakes for each staker, then, once the own stakes are
 * read, the commission lines of one validator every so many stakers. Four pages of five are made from the stakers and have nothing
 * without one; the ten largest hold 74 % of the whole stake (2026-12-31). The commission lines are one figure of one page.
 */
export const FIRST_OWN_A_STAKER = 2;
export const FIRST_STAKERS_A_REWARDS = 3;
export const LOOP_LOCK = 'lock:validators:read';
export const LOOP_LOCK_TTL_S = 60;

/** The addresses read one by one: the largest stakers, listed again once a day. */
export const LIST_SIZE = 100;
export const LIST_EVERY_MS = DAY_MS;
export const LIST_RETRY_MS = HOUR_MS;
/** The list of all stakers is used while its sum is the stake of the register, to this share of it. */
export const RANKING_TOLERANCE = 0.005;

/* The daily record of the register */

export const REGISTER_DAY_TICK_MS = MINUTE_MS;
export const REGISTER_DAY_LOCK = 'lock:validators:register-day';
export const REGISTER_DAY_LOCK_TTL_S = 60;
/** How long the days read from the database are reused. */
export const DAYS_MEMO_MS = 10 * MINUTE_MS;
export const DAYS_TIMEOUT_MS = 5_000;
/** Days served, and the furthest day a change is measured from. */
export const HISTORY_DAYS = 365;
/** `GET /validators/queue/history`: the table `validator_queue_day` gets a row a day; a failed read keeps the last one. */
export const QUEUE_HISTORY_EVERY_MS = 10 * MINUTE_MS;
export const QUEUE_HISTORY_STALE_MS = HOUR_MS;
export const QUEUE_HISTORY_RETRY_MS = MINUTE_MS;
export const CHANGE_DAYS = 30;

/** How long the shared inputs and one serialized answer are reused. */
export const PAGE_MEMO_MS = 10_000;
/** How long a request waits for the list of all stakers when nobody asked for it lately. */
export const RANKING_WAIT_MS = 8_000;

/* Rules */

/** Hyperliquid answers 2,000 rows of history at most, the newest ones. */
export const HISTORY_MAX_ROWS = 2_000;
export const WINDOW_DAYS = { day: 1, week: 7, month: 30 } as const;
/** An undelegation followed by a delegation of the same address to another validator within this time is a move. */
export const MOVE_WITHIN_MS = DAY_MS;
/** History kept of an address: the longest window, the time a move may take before it, and a day of margin. */
export const HISTORY_KEEP_MS = 32 * DAY_MS;

/** Hyperliquid documentation, read on 23 Dec 2026. */
export const DOCUMENTED = { unstakingDays: 7, delegationLockDays: 1, minimumOwnStake: 10_000, ownStakeLockDays: 365, maxPendingWithdrawals: 5 } as const;
export const QUEUE_MS = DOCUMENTED.unstakingDays * DAY_MS;
/** Fee discount by staked HYPE, strictly above each threshold (Hyperliquid documentation, read on 23 Dec 2026). */
export const STAKING_TIERS = [
  { key: 'diamond', label: 'Diamond', above: 500_000, discount: 0.4 },
  { key: 'platinum', label: 'Platinum', above: 100_000, discount: 0.3 },
  { key: 'gold', label: 'Gold', above: 10_000, discount: 0.2 },
  { key: 'silver', label: 'Silver', above: 1_000, discount: 0.15 },
  { key: 'bronze', label: 'Bronze', above: 100, discount: 0.1 },
  { key: 'wood', label: 'Wood', above: 10, discount: 0.05 },
] as const;

/** The stakers by size: from 1 to 1,000,000 HYPE, ten steps for each power of ten, then one on each side. */
export const SIZE_POWERS = { from: 0, to: 6, steps: 10 } as const;
/** How far from the amount of a tier an address still counts as near it, as a share of that amount. */
export const NEAR_TIER = 0.1;

/** Commission classes of the active validators, each up to its bound (included). */
export const COMMISSION_CLASSES = [
  { key: 'zero', upTo: 0 },
  { key: 'over0to2', upTo: 0.02 },
  { key: 'over2to3', upTo: 0.03 },
  { key: 'over3to5', upTo: 0.05 },
  { key: 'over5', upTo: 1 },
] as const;

export const TOP_COUNTS_KNOWN = [1, 5, 10, 20] as const;
export const TOP_COUNTS_ALL = [10, 50, 100, 500, 1_000, 5_000, 10_000] as const;
export const DESCRIPTION_MAX_CHARS = 300;
export const LARGEST_SHOWN = 10;
export const QUEUE_ROWS_SHOWN = 50;
export const EVENTS_SHOWN = 600;
