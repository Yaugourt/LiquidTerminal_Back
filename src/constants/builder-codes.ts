/**
 * Parameters of the Builder codes section: the reads of the data indexer it makes, how long each is kept, and the
 * rules of its figures. Every read is started by a request (nothing polls when nobody looks) and kept one minute, so
 * the figures a page compares are read in the same minute and a busy page costs one read per key and per minute.
 */

const MINUTE_MS = 60_000;

/** The windows of the data indexer's builder routes, in the order of the pages. */
export const BUILDER_CODES_WINDOWS = ['1h', '24h', '7d', '30d'] as const;
export type BuilderCodesWindow = (typeof BUILDER_CODES_WINDOWS)[number];

/** Days in a window, for a figure per day. The hour is shorter than a day: it has none. */
export const BUILDER_CODES_WINDOW_DAYS: Record<BuilderCodesWindow, number | null> = { '1h': null, '24h': 1, '7d': 7, '30d': 30 };

/** The sorts the data indexer applies to its ranking, by the name of the measure on our side. */
export const BUILDER_CODES_SORTS = { builderFees: 'builder_fees', volume: 'volume', users: 'users', fills: 'fills' } as const;
export type BuilderCodesSort = keyof typeof BUILDER_CODES_SORTS;

/** Rows of the Overview's ranking, one per sort the visitor can pick. */
export const BUILDER_CODES_OVERVIEW_TOP = 10;
/** Rows of the rankings the concentration is measured on: the most the data indexer gives in one page. */
export const BUILDER_CODES_CONCENTRATION_ROWS = 100;
/** The tiers of the concentration panel: the largest, the 3, 10 and 100 largest. */
export const BUILDER_CODES_CONCENTRATION_TIERS = [1, 3, 10, 100] as const;

/**
 * Each input is read again once its copy is a minute old (55 s, so that a page polling every 60 s finds it renewed),
 * and its last copy is kept an hour: an outage serves the last figures, dated by their own read time.
 */
export const BUILDER_CODES_INPUT_TTL_S = 55;
export const BUILDER_CODES_LAST_COPY_KEEP_S = 3_600;
/** An input served from a copy older than this is `stale` (three of its periods). */
export const BUILDER_CODES_STALE_AFTER_MS = 3 * MINUTE_MS;
/**
 * Two reads compared in one figure (a ranking against the total of its window) must have been made within this much of
 * each other; further apart, the share is not given (a part read at another time than its whole can exceed it).
 */
export const BUILDER_CODES_SAME_MINUTE_MS = MINUTE_MS;

/** Redis keys of the inputs, one per read. Versioned: a change of the stored shape starts on fresh keys. */
export const BUILDER_CODES_KEY = {
  statsAll: 'builder-codes:v1:stats-all',
  top: (window: BuilderCodesWindow, sort: BuilderCodesSort, limit: number) => `builder-codes:v1:top:${window}:${sort}:${limit}`,
  builder: (address: string, window: BuilderCodesWindow) => `builder-codes:v1:builder:${address}:${window}`,
  users: (address: string, window: BuilderCodesWindow, limit: number) => `builder-codes:v1:users:${address}:${window}:${limit}`,
} as const;

/** The Overview answer is rebuilt at most this often per process when its inputs did not change. */
export const BUILDER_CODES_OVERVIEW_MEMO_MS = 10_000;

/** Rows of the Builders tab: the most the data indexer gives in one page, sorted by the data indexer itself. */
export const BUILDER_CODES_BUILDERS_ROWS = 100;

/**
 * Codes withheld by default, stored as SHA-256 so the repo never spells them: the hex digest of each registered code in
 * upper case. A builder whose code hashes to one of these keeps its address and says a name is withheld. Setting
 * `BUILDER_CODES_WITHHELD_NAMES` (codes in clear, given by the operator at runtime, even an empty string) replaces this
 * list, so the product owner can unmask a name.
 */
export const BUILDER_CODES_DEFAULT_WITHHELD: readonly string[] = [
  'b9b9c575afbb25b9ba9a03b018869ec6bd2ab846043e1807fe3e7072edf2e0e3',
  '9131b9c5515083fa6dbdebc9d72f01ca722d0261dd5ff454c8863fb6f7aa6f0d',
  'a4f49fc92044be466ffbaf9b748400ab51fed74adf14810d4f5cf7372e6149a6',
  '8920bab4890ed3e00e8514f53c880aaf84b138ed8979a8ab4af64ad75bb136d3',
  '98f054fd8cda8605f30ec1e6178dc5c144bc51c5c24cc67b6286831295e44c9e',
  'e08ccfe00fa8c2bd295cb5f6b6331605ac6e9a487fd01fd3b4757ae5943e0fd7',
  '2187e29a2b3cac48dcd22a3041b4177a7b074f4f3b564109dbe713200b22ff97',
  '8c834cdb235f931f74393d20b5126e3579da61df8c646154a458f2fefd2fa84e',
  '99938297b4741eae08a19c4047ab3531a81c9bf1e2ba2cd6341237938e31978f',
];

/** Users listed on the page of one builder: its largest by builder fees, as the data indexer ranks them. */
export const BUILDER_CODES_BUILDER_USERS = 10;

/** The ranges of `GET /builder-codes/trends` and their length in days (`all`: from the first stored day). */
export const BUILDER_CODES_TRENDS_RANGES = ['30d', '90d', '180d', 'all'] as const;
export type BuilderCodesTrendsRange = (typeof BUILDER_CODES_TRENDS_RANGES)[number];
export const BUILDER_CODES_TRENDS_RANGE_DAYS: Record<Exclude<BuilderCodesTrendsRange, 'all'>, number> = { '30d': 30, '90d': 90, '180d': 180 };
export const BUILDER_CODES_TRENDS_DEFAULT_RANGE: BuilderCodesTrendsRange = '90d';
/** Builders drawn on their own in the daily fees; the rest are summed into one series. */
export const BUILDER_CODES_TRENDS_TOP_BUILDERS = 12;
/** A day counts as read when its total is at least this part of the median of the read days before it (Q248). */
export const BUILDER_CODES_TRENDS_READ_SHARE = 0.05;
/** The read days the median of that rule is taken over. */
export const BUILDER_CODES_TRENDS_MEDIAN_DAYS = 60;
/** Days read before the range starts, so the rule has its 60 read days on the first day shown (missing days stretch it). */
export const BUILDER_CODES_TRENDS_LOOKBACK_DAYS = 200;
/** The longest a day's files have been seen to take after the day closes; a table no further behind is on time. */
export const BUILDER_CODES_TRENDS_PUBLISH_LAG_DAYS = 3;
/** Weeks (Monday to Sunday, UTC) of the weekly table, the current one included. */
export const BUILDER_CODES_TRENDS_WEEKS = 13;
/** The sizes of the concentration: the largest 1, 5 and 10 builders of each day. */
export const BUILDER_CODES_TRENDS_TIERS = [1, 5, 10] as const;
/**
 * The fee rates: the largest builders of the last 30 days whatever the range asked, because the question is what an app
 * charges now. One dot a day and a builder.
 */
export const BUILDER_CODES_RATES_DAYS = 30;
/** The most a builder may charge, in basis points (Hyperliquid documentation, "Builder codes": 0.1 % on perps, 1 % on spot). */
export const BUILDER_CODES_FEE_LIMITS_BP = { perps: 10, spot: 100 } as const;
/** The history is read from the table at most this often per range (in process); a failed read serves the last one. */
export const BUILDER_CODES_TRENDS_MEMO_MS = 60_000;
/** The statements run in one transaction under this limit. */
export const BUILDER_CODES_TRENDS_STATEMENT_TIMEOUT_MS = 8_000;
/** A history read older than this is `stale` (three of its periods). */
export const BUILDER_CODES_TRENDS_STALE_AFTER_MS = 3 * MINUTE_MS;

/** The history of one builder: five whole weeks, ending on the last day whose file was read. */
export const BUILDER_CODES_HISTORY_DAYS = 35;
/** The days compared with the ones before them. */
export const BUILDER_CODES_HISTORY_RECENT_DAYS = 7;
/** "One good week": the days in a row that made the most fees. */
export const BUILDER_CODES_HISTORY_BEST_DAYS = 7;
/** Under three weeks read, the best week is a large part of the whole by construction: it is not given. */
export const BUILDER_CODES_HISTORY_MIN_READ_DAYS = 21;
/** A builder read this many days behind is still being caught up: its last weeks are not known. */
export const BUILDER_CODES_HISTORY_BEHIND_DAYS = 14;
/** The history is an extra of the page: a slow database gives it up rather than hold the figures of the data indexer. */
export const BUILDER_CODES_HISTORY_STATEMENT_TIMEOUT_MS = 2_000;
/** Builders whose history is kept in a process, for `BUILDER_CODES_TRENDS_MEMO_MS`. */
export const BUILDER_CODES_HISTORY_KEEP = 500;
