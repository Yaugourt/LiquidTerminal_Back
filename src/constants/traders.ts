/**
 * Parameters of the Traders section: the population of addresses that trade on Hyperliquid. Every input is a copy
 * another part of the API already keeps (the ranking file of Hyperliquid in memory, the data indexer's rankings behind
 * their shared cache, the hourly samples, the positioning cohort, the liquidation table): a request never starts a
 * read of its own beyond those shared caches, and the section adds no loop.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** The windows of Hyperliquid's ranking file, in the order of the pages. */
export const TRADERS_FILE_WINDOWS = ['day', 'week', 'month', 'allTime'] as const;
export type TradersFileWindow = (typeof TRADERS_FILE_WINDOWS)[number];

/** The data indexer's ranked windows whose `total` counts the addresses that traded (always read `by=volume`). */
export const TRADERS_RANKING_WINDOWS = ['7d', '30d', 'all'] as const;
export type TradersRankingWindow = (typeof TRADERS_RANKING_WINDOWS)[number];

/**
 * Size classes of an account by its value now, in dollars: [min, max). The last class has no upper bound. A class is
 * the value of today, so an emptied account sits in the first one whatever it traded before.
 */
export const TRADERS_SIZE_CLASSES = [
  { key: 'under1k', min: 0, max: 1_000 },
  { key: '1kTo10k', min: 1_000, max: 10_000 },
  { key: '10kTo100k', min: 10_000, max: 100_000 },
  { key: '100kTo1m', min: 100_000, max: 1_000_000 },
  { key: '1mTo10m', min: 1_000_000, max: 10_000_000 },
  { key: '10mPlus', min: 10_000_000, max: null },
] as const;
export type TradersSizeClass = (typeof TRADERS_SIZE_CLASSES)[number]['key'];

/** The ranks a concentration share is given for: the share held by the N largest. */
export const TRADERS_CONCENTRATION_TOPS = [10, 100, 1_000] as const;

/** Rows of the Overview's ranking door and of its largest positions. */
export const TRADERS_OVERVIEW_TOP = 5;

/** The data indexer recomputes its 7 d and 30 d rankings every 5 minutes, the all-time one every hour: three periods late is `stale`. */
export const TRADERS_RANKING_STALE_AFTER_MS: Record<TradersRankingWindow, number> = { '7d': 15 * MINUTE_MS, '30d': 15 * MINUTE_MS, all: 3 * HOUR_MS };

/**
 * The ranking file is read on demand by the shared client (served while younger than 5 minutes, then evicted): a copy
 * older than this is `stale`. The file itself changes far less often than that (no cadence is published).
 */
export const TRADERS_FILE_STALE_AFTER_MS = 15 * MINUTE_MS;

/** The hourly samples of the active count (`metric_snapshots`, key `active_users_24h`) read for the Overview. */
export const TRADERS_SERIES_HOURS = 720;
/** The samples are read again at most this often per process (one indexed query). */
export const TRADERS_SERIES_MEMO_MS = 5 * MINUTE_MS;
/** After a failed read of them, how long the requests get the last read (or the failure) before the next try. */
export const TRADERS_SERIES_RETRY_MS = MINUTE_MS;

/** The liquidation table is counted again at most this often per process (one indexed query per window). */
export const TRADERS_LIQUIDATED_MEMO_MS = MINUTE_MS;
/** The windows the liquidated wallets are counted over. */
export const TRADERS_LIQUIDATED_WINDOWS_MS = { '24h': 24 * HOUR_MS, '7d': 7 * 24 * HOUR_MS } as const;
/** Hyperliquid liquidates wallets every few minutes: with nothing stored for this long, our ingestion has stopped. */
export const TRADERS_LIQUIDATED_STALE_AFTER_MS = 2 * HOUR_MS;
export type TradersLiquidatedWindow = keyof typeof TRADERS_LIQUIDATED_WINDOWS_MS;

/** The count of addresses that traded in 24 h, read again at most this often per process (the shared cache holds it 15 s). */
export const TRADERS_ACTIVE_MEMO_MS = 15_000;
/** The vault list copy (kept by the vaults loop every 30 s), read again at most this often per process. */
export const TRADERS_VAULTS_MEMO_MS = 5 * MINUTE_MS;
/** The vault list copy that keeps the closed vaults too: a closed vault is still a vault address. */
export const TRADERS_VAULTS_KEY = 'vaults:filtered_list_all';


/**
 * A name chosen by the holder (`displayName` of the ranking file) is shown only when it has the form of a name: no
 * "@", nothing that looks like a web address or a domain, not digits only, at most this many characters.
 */
export const TRADERS_NAME_MAX_LENGTH = 32;

/**
 * How long the section keeps its digest of Hyperliquid's ranking file before it asks the leaderboard client again. The
 * file is about 40 MB and changes rarely; the client downloads it again when its own copy is older than 60 s, so this
 * memo is what bounds the downloads the section causes (at most one per 10 minutes per process).
 */
export const TRADERS_FILE_MEMO_MS = 10 * MINUTE_MS;

/** Leaderboard: rows a page asks for at a time, and the most it may hold (the listed source; the ranked one stops at 100). */
export const TRADERS_LEADERBOARD_STEP = 25;
export const TRADERS_LEADERBOARD_MAX_LISTED = 200;
export const TRADERS_LEADERBOARD_MAX_RANKED = 100;
/**
 * ROI is shown only for an account worth at least this much now and with at least this volume in the window (Q210):
 * under it, a small account with a lucky trade would fill the top with thousands of percent.
 */
export const TRADERS_ROI_MIN_VALUE = 10_000;
export const TRADERS_ROI_MIN_VOLUME = 100_000;
/** A win rate is shown only from this many closed round trips (Q211): one winning trade is not 100 %. */
export const TRADERS_WIN_RATE_MIN_TRADES = 10;
/** "Staying at the top": the size of the top compared across windows. */
export const TRADERS_STAYING_TOP = 100;

/** Activity: every hourly sample kept is read for the "All kept" window (the table keeps them from 2 September 2026). */
export const TRADERS_SERIES_KEPT_HOURS = 24 * 400;
/** The last hourly sample is stale past this: the sampler writes one each hour and rewrites it every 5 minutes. */
export const TRADERS_SERIES_STALE_AFTER_MS = 2 * HOUR_MS;
/** The windows of the Activity series, and of the most active addresses (the ones the API's poller keeps warm, and 7 days). */
export const TRADERS_SERIES_WINDOWS = ['7d', '30d', 'all'] as const;
export type TradersSeriesWindow = (typeof TRADERS_SERIES_WINDOWS)[number];
export const TRADERS_SERIES_WINDOW_HOURS: Record<Exclude<TradersSeriesWindow, 'all'>, number> = { '7d': 7 * 24, '30d': 30 * 24 };
export const TRADERS_ACTIVE_HOURS = [1, 4, 12, 24, 168] as const;
export type TradersActiveHours = (typeof TRADERS_ACTIVE_HOURS)[number];
/** The most active list is kept this long per window (the API's poller refreshes the shared copy). */
export const TRADERS_ACTIVE_LIST_MEMO_MS = MINUTE_MS;

/** Distribution: the ranks a cumulative share is given for, and the edges of the result classes in USD (a result of
 * exactly zero has its own class, between the losses and the gains). */
export const TRADERS_DISTRIBUTION_TOPS = [10, 100, 1_000, 10_000] as const;
export const TRADERS_RESULT_EDGES = [10, 100, 1_000, 10_000, 100_000, 1_000_000] as const;
/** A result within this many dollars of zero is "near zero". */
export const TRADERS_NEAR_ZERO_USD = 100;

/* The days (`GET /traders/days`): one value per closed UTC day, from what our database already holds. */

/** Two of the hourly samples are read once a day each (their 23:00 row), again at most this often per process. */
export const TRADERS_DAYS_SAMPLES_MEMO_MS = 10 * MINUTE_MS;
/** After a failed read of the samples, how long the requests get the last read (or the failure) before the next try. */
export const TRADERS_DAYS_SAMPLES_RETRY_MS = MINUTE_MS;
/** The daily closes of Bitcoin are a copy the HYPE section keeps in Redis, read again at most this often per process. */
export const TRADERS_DAYS_CLOSES_MEMO_MS = 10 * MINUTE_MS;
/** One Redis copy of the liquidated wallets per closed day, written when a day is added; it outlives the days it holds. */
export const TRADERS_LIQUIDATED_DAYS_KEY = 'traders:liquidated-days:v1';
export const TRADERS_LIQUIDATED_DAYS_TTL_S = 120 * 86_400;
export const TRADERS_LIQUIDATED_DAYS_LOCK = 'lock:traders:liquidated-days';
export const TRADERS_LIQUIDATED_DAYS_LOCK_TTL_S = 120;
/** Closed days kept, and how many of them one statement counts (the first fill is nine statements, then one a day). */
export const TRADERS_LIQUIDATED_DAYS_KEPT = 90;
export const TRADERS_LIQUIDATED_DAYS_PER_READ = 10;
/** A day is counted from this long after its end: the feed's last rows are in. */
export const TRADERS_LIQUIDATED_DAYS_SETTLE_MS = HOUR_MS;
/** Hours of a day that may hold no liquidation at all: with more, our table was not being filled and the day is left out. */
export const TRADERS_LIQUIDATED_DAYS_EMPTY_HOURS = 2;
/** A day left out is counted again (a late repair of the table may complete it), this often, until it is this old. */
export const TRADERS_LIQUIDATED_DAYS_AGAIN_MS = 6 * HOUR_MS;
export const TRADERS_LIQUIDATED_DAYS_FINAL_MS = 4 * 24 * HOUR_MS;
/** The copy is looked at again at most this often per process; this soon while the process holds no day at all. */
export const TRADERS_LIQUIDATED_DAYS_LOOK_MS = 10 * MINUTE_MS;
export const TRADERS_LIQUIDATED_DAYS_RETRY_MS = MINUTE_MS;
/** How long a request waits for the very first count; after it the block says it is not there yet and the next poll finds it. */
export const TRADERS_LIQUIDATED_DAYS_FIRST_WAIT_MS = 5_000;
/** The day before must be there by now, or a daily series is late: a closed day and a half. */
export const TRADERS_DAYS_STALE_AFTER_MS = 36 * HOUR_MS;

/** Win rate against result: the two lists of the data indexer that are not chosen by result, 50 addresses each. */
export const TRADERS_WIN_RATE_LISTS = ['volume', 'trades'] as const;
/** The poller writes them every minute: past five of them the last read is old. */
export const TRADERS_WIN_RATE_STALE_MS = 5 * MINUTE_MS;
export const TRADERS_WIN_RATE_MEMO_MS = 20_000;
/** "Wins often": more than this share of its trades. */
export const TRADERS_WIN_RATE_OFTEN = 0.5;
