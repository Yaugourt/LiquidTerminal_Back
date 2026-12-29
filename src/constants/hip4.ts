/**
 * Parameters of the HIP-4 section (outcome markets): the bound on deployer names, the copy of Hyperliquid's market
 * list and how old it may be, the rules of the figures. The section's loop is the only code here that starts a read;
 * a route only reads copies.
 */

import { nonNegativeIntEnv } from '../utils/env';

const MINUTE_MS = 60_000;

/** Deployer names a registry may hold. Four exist today; the bound keeps any key space made from deployer names at a fixed size. */
export const HIP4_DEPLOYER_MAX = 32;
/**
 * The permissions a deployer can hand to another address (`subDeployers` of `outcomeMeta`), in the order of the pages:
 * register a market of each kind, then settle. A deployer's delegation is "full" when an address holds all five.
 */
export const HIP4_PERMISSIONS = ['registerStandaloneOutcomeFromTemplate', 'registerQuestionFromTemplate', 'registerAndAssociateNamedOutcomeFromTemplate', 'settleOutcome', 'settleQuestion'] as const;
/** Bounds on what one deployer's delegations may hold in the copy (the five permissions and a handful of addresses today): past them the delegations are not read, rather than stored unbounded. */
export const HIP4_DELEGATION_MAX_PERMISSIONS = 16;
export const HIP4_DELEGATION_MAX_HOLDERS = 64;

/** The deployer of an outcome that has no `venue`: the protocol's own recurring markets. Not a registry entry, no address, no delegation. */
export const HIP4_PROTOCOL = 'protocol';

/** The market list copy: Hyperliquid's `outcomeMeta` (outcomes, questions, deployers) and `outcomeTemplates`, kept by a loop. */
export const HIP4_MARKETS_KEY = 'hip4:markets:v1';
/** One writer across instances: whoever holds the lock reads Hyperliquid, the others serve the Redis copy. */
export const HIP4_MARKETS_LOCK = 'poll:hip4:markets';
/**
 * The list is read once a minute. The loop looks every 60 s (`REFERENCE_TICK_MS`) and a pass dates its copy at its
 * start, so the next look finds the copy a few milliseconds under 60 s old: due at 45 s means "at every look", where
 * a limit of exactly 60 s would skip one look in two.
 */
export const HIP4_MARKETS_EVERY_MS = 45_000;
/** A list read more than three of its minutes ago is `stale`. */
export const HIP4_MARKETS_STALE_AFTER_MS = 3 * MINUTE_MS;
/** The copy outlives a long outage of Hyperliquid by 15 minutes (s): past it the blocks say there is no copy. */
export const HIP4_MARKETS_REDIS_TTL_S = 15 * 60;
/** The copy in Redis is read again at most this often per process (ms). */
export const HIP4_MARKETS_READ_MEMO_MS = 15_000;
/** Hyperliquid's answer to one of the two reads is awaited this long (ms): `outcomeMeta` is about 100 KB. */
export const HIP4_READ_TIMEOUT_MS = 5_000;

/** The template registry changes when a kind of market is added: read once an hour. */
export const HIP4_TEMPLATES_EVERY_MS = 60 * MINUTE_MS;
/** A registry read more than three hours ago is `stale`. */
export const HIP4_TEMPLATES_STALE_AFTER_MS = 3 * 60 * MINUTE_MS;
/** After a failed read of the registry the next try waits this long (ms): each try is a call of weight 20, and titles fall back to the market's name meanwhile. */
export const HIP4_TEMPLATES_RETRY_MS = 2 * MINUTE_MS;

/** The spot poller's copy of `spotMeta` and the contexts (`[spotMeta, contexts]`), with the time of its last write: the `#` contexts of the outcome sides are in it. */
export const HIP4_SPOT_RAW_KEY = 'spot:raw_data';
export const HIP4_SPOT_RAW_AT_KEY = 'spot:raw_data:updated_at';
/** The outcome contexts are read again from Redis at most this often per process (ms): the REST read that carries them is every 20 to 60 s. */
export const HIP4_CONTEXTS_MEMO_MS = 30_000;
/** Contexts last written more than three minutes ago are `stale`. */
export const HIP4_CONTEXTS_STALE_AFTER_MS = 3 * MINUTE_MS;

/** An answer is kept this long (ms) at most: a block whose copy turns `stale`, or a market that passes its closing time, changes without any input changing. */
export const HIP4_OVERVIEW_MEMO_MS = 10_000;
/** Markets of the Overview's most-traded lists, as the mockup draws them, and of its closing list. */
export const HIP4_OVERVIEW_MOST_TRADED = 10;
export const HIP4_OVERVIEW_CLOSING_SOON = 8;
/** The windows of the closing counts: a market closes "within 1 h, 24 h, 7 d" when its closing time is in (now, now + window]. */
export const HIP4_CLOSE_WINDOWS_MS = { h1: 60 * MINUTE_MS, h24: 24 * 60 * MINUTE_MS, d7: 7 * 24 * 60 * MINUTE_MS } as const;
/** Two sides of a market are the same collateral when their supplies differ by less than this (contracts): the supplies are decimal strings summed as floats. */
export const HIP4_SUPPLY_EPSILON = 1e-6;

/** A deployer's name in a route: at most this many characters (registry names are 2 to 4 letters), checked before the name is looked up. */
export const HIP4_DEPLOYER_NAME_MAX_LENGTH = 32;
/** The deployer answers are kept this long (ms) at most, as the Overview's: a status that turns `stale`, or a market that passes its closing time, changes without any input changing. */
export const HIP4_DEPLOYERS_MEMO_MS = 10_000;
/**
 * Markets listed on the page of one deployer, most contracts first. The page says the bound; `total` says how many there
 * are. The deployer with the most markets has 113 today (skew, isolated outcomes; the whole section has 214), so the
 * bound leaves room: a list cut at 100 would hide the least traded markets of the biggest deployer.
 */
export const HIP4_DEPLOYER_MARKETS_MAX = 300;

/*
 * The live fills of the section (`services/hip4/hip4.fills-feed.service.ts`): read from the live socket the back
 * already holds, kept in RAM and copied to Redis. No upstream call is made by a request.
 */
export const HIP4_LAST_TRADES_KEY = 'hip4:lasttrade:v1';
export const HIP4_FILLS_RING_KEY = 'hip4:fills:ring:v1';
/** One copy of the counters per UTC day: `hip4:fees:day:2026-12-07`. */
export const HIP4_FEES_DAY_KEY_PREFIX = 'hip4:fees:day:';
export const HIP4_LAST_TRADES_TTL_S = 7 * 24 * 60 * 60;
export const HIP4_FILLS_RING_TTL_S = 24 * 60 * 60;
export const HIP4_FEES_DAY_TTL_S = 40 * 24 * 60 * 60;
/** The copies are written when something changed, this often at most (ms). */
export const HIP4_FILLS_SAVE_EVERY_MS = 30_000;
/** One look at what is due (copies, attribution, seed): no upstream call unless one of them asks for it. */
export const HIP4_FILLS_TICK_MS = 5_000;

/** Coins whose last trade is kept: the section has under 700 side coins; past this the coins traded longest ago leave. */
export const HIP4_LAST_TRADES_MAX = 2_000;
/** Lines of the list: of the whole section, of each coin that traded and of each deployer (so that a quiet one is not pushed out by a busy one). */
export const HIP4_FILLS_RING_GLOBAL = 200;
export const HIP4_FILLS_RING_COIN = 40;
export const HIP4_FILLS_RING_DEPLOYER = 50;
/** Rows of one answer of `GET /hip4/fills`. */
export const HIP4_FILLS_LIMIT_MAX = 50;

/** The outcome to deployer map follows the market list at this pace (ms); an outcome that left the list keeps its place for a day. */
export const HIP4_ATTRIBUTION_EVERY_MS = MINUTE_MS;
export const HIP4_DEPARTED_KEEP_MS = 24 * 60 * MINUTE_MS;

/** The socket down this long (ms) makes the list `stale`. */
export const HIP4_STREAM_DOWN_AFTER_MS = MINUTE_MS;
/** Holes of the stream that are kept, newest last: of the list, and of one day's counters. */
export const HIP4_FILLS_GAPS_MAX = 50;
export const HIP4_FEES_DAY_GAPS_MAX = 200;
/** Lines held back at boot until the day's stored counters are read (about six minutes at the observed rate). */
export const HIP4_FEES_PENDING_MAX = 5_000;

/** The one read that fills the list again after a reconnection (`2 + ceil(rows / 10)` credits: 22), at most this often. */
export const HIP4_FILLS_GAP_FILL_LIMIT = 200;
export const HIP4_FILLS_GAP_FILL_MIN_INTERVAL_MS = 10 * MINUTE_MS;
/** A read that failed is tried again at the next ticks, this many tries in all: 200 lines are seconds of a busy day, a later page would no longer reach the hole. */
export const HIP4_FILLS_GAP_FILL_TRIES = 3;
/** At boot, an outcome with at least this many contracts in 24 h and no restored last trade is read once (3 credits), up to this many outcomes. */
export const HIP4_SEED_MIN_CONTRACTS = 100_000;
export const HIP4_SEED_MAX_CALLS = 100;
/** A seed given up (three failures in a row) goes on after this long (ms), for the outcomes still without a trade. */
export const HIP4_SEED_RETRY_MS = 10 * MINUTE_MS;

/*
 * The Markets tab (`GET /hip4/markets`): a filtered, sorted page of the digest, made at each request from RAM.
 */
/** Rows of one page of the list; the first is the default. */
export const HIP4_MARKETS_PAGE_SIZES = [25, 50, 100] as const;
/** A search of the titles: at most this many characters. */
export const HIP4_SEARCH_MAX_LENGTH = 64;
/** UTC days of the closing schedule, the day of the reading being the first. */
export const HIP4_SCHEDULE_DAYS = 14;
/** Markets of the list of those awaiting their result, the longest wait first. */
export const HIP4_AWAITING_ROWS = 8;

/*
 * The Activity tab (`GET /hip4/activity` and `/activity/history`): the provider's series, read by two views of the view
 * scheduler, and the fill sizes counted on the live stream.
 */
const HOUR_MS = 60 * MINUTE_MS;
export const HIP4_HOUR_MS = HOUR_MS;
export const HIP4_DAY_MS = 24 * HOUR_MS;

export const HIP4_ANALYTICS_1D_VIEW_KEY = 'hip4:analytics:v1:1d';
export const HIP4_ANALYTICS_1H_VIEW_KEY = 'hip4:analytics:v1:1h';
/** Each series is read once an hour, watched or not (`activeS` and `idleS`). */
export const HIP4_ANALYTICS_EVERY_S = 60 * 60;
/** A series read more than three of its periods ago is `stale`. */
export const HIP4_ANALYTICS_STALE_AFTER_MS = 3 * HIP4_ANALYTICS_EVERY_S * 1000;
/** Days asked for in one page (the series holds about 220 in December 2026; a row is billed, not the limit). Past it the provider's cursor is followed. */
export const HIP4_ANALYTICS_1D_LIMIT = 2_000;
/** A stop for a cursor that never ends: 10,000 days. */
export const HIP4_ANALYTICS_1D_MAX_PAGES = 5;
/** Hours asked for: 30 days, more than the 28 whole days the longest period of the hours of the day needs. One page, the cursor is not followed. */
export const HIP4_ANALYTICS_1H_LIMIT = 720;
/**
 * A bucket is kept once it ended this long before the read. The provider's figures come from a pre-aggregated view whose
 * delay is not documented: a read made a few seconds after midnight could give a last day that is still filling. Ten
 * minutes is our margin, not a measured one; a day read too early would be replaced at the next hourly read anyway.
 */
export const HIP4_ANALYTICS_CLOSE_MARGIN_MS = 10 * MINUTE_MS;

/** Calendar days of the glance, the last complete one included. */
export const HIP4_GLANCE_DAYS = 30;
/** A step: the fills of the day, and their mean over seven days, at least twice those before; and that mean rose at least this many times more than the buy notional's. */
export const HIP4_STEP_DAY_RATIO = 2;
export const HIP4_STEP_WEEK_RATIO = 2;
export const HIP4_STEP_FILLS_OVER_NOTIONAL = 1.67;
export const HIP4_STEP_DAYS = 7;
/** The two periods of the hours of the day, in calendar days. */
export const HIP4_HOURS_MONTH_DAYS = 28;
export const HIP4_HOURS_WEEK_DAYS = 7;
/** Markets of the most traded list of the Activity tab. */
export const HIP4_ACTIVITY_MOST_TRADED = 25;
/** The two answers are built at most once per this long (ms): the statuses, the counted sizes and the closings follow the clock. */
export const HIP4_ACTIVITY_MEMO_MS = 10_000;

/** The classes of fill size, by their lower bound in contracts. A size under 1 goes in the first. */
export const HIP4_SIZE_CLASSES = [
  { min: 1, max: 1 },
  { min: 2, max: 9 },
  { min: 10, max: 99 },
  { min: 100, max: 999 },
  { min: 1_000, max: null },
] as const;
/** The copy of the counted sizes, written with the other copies of the live fills; it lasts as long as its window. */
export const HIP4_SIZES_KEY = 'hip4:fills:sizes:v1';
export const HIP4_SIZES_TTL_S = 24 * 60 * 60;
/** Hourly buckets of the window: the hour in progress and the 23 before it. */
export const HIP4_SIZES_HOURS = 24;
/** Holes of the stream kept for the window; past this the oldest leaves and the counting is said to start after it. */
export const HIP4_SIZES_GAPS_MAX = 500;
/** A line seen again within this long is not counted twice (the socket client already merges its two sockets; this guards one that replays). */
export const HIP4_SIZES_SEEN_PERIOD_MS = 10 * MINUTE_MS;
export const HIP4_SIZES_SEEN_MAX = 50_000;

/*
 * The Settled tab: the tracker that follows the market list and reads the results (`hip4.settlements.service.ts`), the
 * store of results it keeps in Redis, and `GET /hip4/settled`.
 */
/** The head of the store: what it holds and the version of each day of rows. Read before anything else. */
export const HIP4_SETTLED_HEAD_KEY = 'hip4:settled:head:v1';
/** The rows, one key per UTC day of `settledAt` (`hip4:settled:rows:v1:2026-12-07`): a new result rewrites one day. */
export const HIP4_SETTLED_ROWS_KEY_PREFIX = 'hip4:settled:rows:v1:';
/** Counts by result kind per UTC day, kept apart from the rows and longer than them. */
export const HIP4_SETTLED_DAYS_KEY = 'hip4:settled:days:v1';
/** The tracker's own state: the outcomes listed at the last reading and those whose result is still to be read. */
export const HIP4_SETTLED_TRACKER_KEY = 'hip4:settled:tracker:v1';
/** One writer across instances. */
export const HIP4_SETTLED_LOCK = 'poll:hip4:settled';
export const HIP4_SETTLED_LOCK_TTL_S = 60;
export const HIP4_SETTLED_DAYS_KEPT = 400;
export const HIP4_SETTLED_TTL_S = HIP4_SETTLED_DAYS_KEPT * 24 * 60 * 60;
/** Results held, the newest; the counts per day outlive them. */
export const HIP4_SETTLED_ROWS_MAX = 10_000;
/** How often the tracker looks at what is due. It reads nothing when nothing is. */
export const HIP4_SETTLED_TICK_MS = 10_000;
/** The least time between two reads of `settledOutcome` (weight 20 each): at most 2 a minute, and fewer beside the Spot order books (`history.minute.ts`). */
export const HIP4_SETTLED_READ_EVERY_MS = 30_000;
/** A read that gave nothing is tried again after this long. */
export const HIP4_SETTLED_RETRY_MS = 10 * MINUTE_MS;
/** A `null` answer (not settled) is asked again this many times, then the outcome is `unread`. */
export const HIP4_SETTLED_NULL_RETRIES = 3;
/** An outcome gone this long whose result was not read is `unread`. */
export const HIP4_SETTLED_UNREAD_AFTER_MS = 24 * 60 * MINUTE_MS;
/** Outcomes waiting for their result; past this the least traded are `unread`. */
export const HIP4_SETTLED_QUEUE_MAX = 5_000;
/** `unread` outcomes remembered, the latest. */
export const HIP4_SETTLED_UNREAD_MAX = 5_000;
/** Two readings of the list further apart than this leave a gap: a market born and settled in between was never seen. */
export const HIP4_SETTLED_GAP_AFTER_MS = 5 * MINUTE_MS;
export const HIP4_SETTLED_GAPS_MAX = 100;
/**
 * A reading that could not read some rows, or that lost more than `DROP_MIN` outcomes and more than this share of them
 * at once, may be a partial list: an outcome it lacks leaves only after `CONFIRM_READINGS` readings without it.
 */
export const HIP4_SETTLED_DROP_MIN = 50;
export const HIP4_SETTLED_DROP_SHARE = 0.4;
export const HIP4_SETTLED_CONFIRM_READINGS = 5;
/** Fallback outcomes remembered, so that the provider's list never adds one as a result. */
export const HIP4_SETTLED_FALLBACKS_MAX = 2_000;
/** Raw rows asked per page of the provider's lists while the history is read (`2 + ceil(rows / 10)` credits: 22). */
export const HIP4_SETTLED_SEED_PAGE = 200;
/** A stop for a list that never ends, per list. */
export const HIP4_SETTLED_SEED_PAGES_MAX = 40;
/** The provider's first page is read again this often (50 raw rows, 7 credits, about 17 results). */
export const HIP4_SETTLED_RECONCILE_EVERY_MS = 60 * MINUTE_MS;
export const HIP4_SETTLED_RECONCILE_PAGE = 50;
/** After a stop longer than this the provider's whole list is read again: its first page holds a few days of results. */
export const HIP4_SETTLED_REFILL_AFTER_MS = 24 * 60 * MINUTE_MS;
/** Markets of the reconcile's page that nothing names, looked up one by one (3 credits), at most this many a pass. */
export const HIP4_SETTLED_LOOKUPS_MAX = 20;
/** After a failed read of the provider, the next try. */
export const HIP4_SETTLED_PROVIDER_RETRY_MS = 5 * MINUTE_MS;
export const HIP4_SETTLED_PROVIDER_LATE_MS = 3 * 60 * MINUTE_MS;
/** The tracker last followed the list longer ago than this: the blocks are `stale`. */
export const HIP4_SETTLED_STALE_AFTER_MS = 3 * MINUTE_MS;
/** The head in Redis is read again at most this often per process (ms). */
export const HIP4_SETTLED_READ_MEMO_MS = 15_000;
/** Markets of the list of those awaiting their result on the Settled tab, the longest wait first. */
export const HIP4_SETTLED_AWAITING_ROWS = 50;

/*
 * The page of one market.
 */
/** An answer of a market's page is kept this long (ms) at most: a market passes its closing time, or a status turns `stale`, without any input changing. */
export const HIP4_MARKET_PAGE_MEMO_MS = 10_000;
/** Answers of the page kept, the least recently asked leaving first: the open markets are about 330, and few are read at once. */
export const HIP4_MARKET_PAGE_KEPT = 200;

/*
 * The candles of a market's page.
 */
/** One hour each, this far back. */
export const HIP4_CANDLES_WINDOW_MS = 14 * HIP4_DAY_MS;
/** Once the window is read, only its end is read again and merged: at least this far back. */
export const HIP4_CANDLES_TAIL_MS = 3 * HIP4_HOUR_MS;
/** A coin's candles are read at most this often, and only while a page asks for them. */
export const HIP4_CANDLES_REFRESH_MS = 2 * MINUTE_MS;
/** A coin asked for within this long is watched: the page polls every minute or two. */
export const HIP4_CANDLES_WATCHED_MS = 5 * MINUTE_MS;
/** Coins held in memory, the least recently asked leaving first; its Redis copy stays until its time is up. */
export const HIP4_CANDLES_KEPT = 48;
/** How long a copy is held and served when nothing renews it, in memory and in Redis. */
export const HIP4_CANDLES_KEEP_MS = 6 * HIP4_HOUR_MS;
/** Coins read at once. */
export const HIP4_CANDLES_CONCURRENT = 2;
/** The span the two caps below slide over. */
export const HIP4_CANDLES_CAP_SPAN_MS = MINUTE_MS;
/** Reads started in any such span, at most, whatever they give; a coin over the cap waits for a later tick. */
export const HIP4_CANDLES_READS_PER_MINUTE = 40;
/**
 * Among them, reads of a whole window: each costs twelve times a read of its end. A bound on requests that name many
 * coins, not on visitors: 24 markets nobody had opened for 6 hours can be opened in the same minute without waiting.
 */
export const HIP4_CANDLES_WINDOW_READS_PER_MINUTE = 24;
/** A copy read longer ago than this is served `stale`. */
export const HIP4_CANDLES_STALE_AFTER_MS = 10 * MINUTE_MS;
/** How often the service looks for a watched coin that is due (no upstream call of its own). */
export const HIP4_CANDLES_TICK_MS = 1_000;
export const HIP4_CANDLES_KEY_PREFIX = 'hip4:candles:v1:';
/** HypeDexer credits these candles may spend on the relay in one UTC day, at most: past it, Hyperliquid only. */
export const HIP4_CANDLES_RELAY_CREDITS_PER_DAY = nonNegativeIntEnv('HIP4_CANDLES_RELAY_CREDITS_PER_DAY', 100_000);
export const HIP4_CANDLES_RELAY_CREDITS_KEY_PREFIX = 'hip4:candles:relay-credits:';

/** A probability by strike is drawn from this many quoted strikes that agree. */
export const HIP4_ODDS_MIN_STRIKES = 5;
/** How far a strike's probability may read above a lower strike's and still agree with it. */
export const HIP4_ODDS_TOLERANCE = 0.01;
