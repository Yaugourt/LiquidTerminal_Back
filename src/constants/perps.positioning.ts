import type { PositioningHours } from '../contracts/perps/positioning';

/**
 * Parameters of the Positioning tab of the Perpetuals section: what the cohort is, which copies the loop keeps and
 * for how long, what a history request may ask for and how its answers are kept, and how the two leaderboards are
 * read. Keys carry a `v1` where the shape of what they hold may change, so a deploy never reads the old shape.
 */

const HOUR_MS = 3_600_000;

/* ---- The cohort (read by the loop, shown by the page) ---- */

/** The loop reads at most this many wallets: the cap on the fan-out, and so on the bill. */
export const POSITIONING_COHORT_CAP = 80;
/** The cohort is the first 50 wallets by 24 h volume, then the best 24 h results, until the cap. */
export const POSITIONING_LIST_SIZE = 50;
/** A coin is kept in the hourly table only when this many wallets of the cohort hold it: a row never stands for one or two addresses. */
export const POSITIONING_MIN_TRADERS = 3;
/** The largest positions of a member the page lists. */
export const POSITIONING_MEMBER_TOP_COINS = 3;
/** The share of the gross exposure the "largest markets" figure of the totals counts. */
export const POSITIONING_TOP_MARKETS = 10;

/* ---- What the loop keeps (the copies the routes read) ---- */

/**
 * The loop reads Hyperliquid directly only when the HypeDexer proxy fails (2 weight a wallet). When the minute's
 * weight is already above this, it skips the whole cycle instead (the backend's budget is 1,200 a minute).
 */
export const POSITIONING_FALLBACK_MAX_WEIGHT = 800;
/** The aggregate of the last tick, kept a day so a provider outage shows a stale page instead of an error. The 120 s key of the old routes stays as it was. */
export const POSITIONING_LAST_KEY = 'positioning:aggregate:last';
/** The cohort's members of the last tick (at most 80 rows of about 350 bytes). */
export const POSITIONING_MEMBERS_KEY = 'positioning:members';
export const POSITIONING_COPY_KEEP_S = 24 * 3_600;
/** The loop's period: a copy is `ok` while it is younger than twice this. */
export const POSITIONING_LOOP_PERIOD_S = 60;
export const POSITIONING_STALE_AFTER_S = 2 * POSITIONING_LOOP_PERIOD_S;

/* ---- Storage ---- */

/** A coin row older than this is deleted by the daily job, and the cohort of an older snapshot row is emptied. The longest chart of the pages is a year. */
export const POSITIONING_KEEP_DAYS = 400;
/** Rows a retention statement touches at most: a batch is short, so it never holds a lock for long. */
export const POSITIONING_DELETE_BATCH = 10_000;
/** Batches one retention run may take: a bound, never reached (400 days hold under 1.4 M coin rows). */
export const POSITIONING_MAX_BATCHES = 200;
export const POSITIONING_RETENTION_LOCK = 'poll:perps-positioning:retention';
export const POSITIONING_RETENTION_LOCK_TTL_S = 300;
/**
 * The loop writes the hour's cohort and coin rows to the database at most once per slot of this length (a slot is
 * a wall-clock span aligned on the hour: minutes 00-05, 05-10, ...), per instance, and at the first tick of every
 * slot, so always at the first tick of a new hour. Why not every 60 s tick: both statements rewrite rows (a cohort
 * of about 3.5 KB in JSONB, a new TOAST value, and about 136 coin rows), 1,440 times a day, which is about 196,000
 * dead rows a day plus the TOAST churn and the WAL on the historical database, whose disk is under pressure; the
 * data only has to be right at the end of the hour. So the hour's stored reading is the last one WRITTEN, at most
 * 5 minutes before the hour's end (the market hourly sampler writes on the same 5 minute beat). The live page
 * reads the two Redis copies, which are still written on every tick.
 *
 * The slot is in-process state. With several instances the loop's lock rotates between them, so each may write
 * once per slot: at most instances x 12 writes an hour, and still correct, because the write is a replace of the
 * hour's rows (the later reading overwrites the earlier, never a mix). A write that fails does not mark its slot
 * as written, so the next tick tries again.
 */
export const POSITIONING_DB_WRITE_EVERY_MS = 5 * 60_000;
/** The width of `positioning_coin_hourly.coin`: a longer name would fail the whole batch. */
export const POSITIONING_COIN_MAX_LENGTH = 40;
/** The most addresses of a cohort the column takes: the cap, with room for a change of it. */
export const POSITIONING_COHORT_MAX_STORED = 200;

/* ---- History: `GET /perps/positioning` and `GET /perps/positioning/coin` ---- */

/** The windows a request may ask for, in hours: a day, a week, 30 days. */
export const POSITIONING_HOURS: readonly PositioningHours[] = [24, 168, 720];
export const POSITIONING_DEFAULT_HOURS: PositioningHours = 168;
export const POSITIONING_STEP_MS = HOUR_MS;
/**
 * The window's last hour is the hour in progress (the cohort's positions are a stock, and the table row of
 * the hour is rewritten every 5 minutes), except during the first minutes of an hour: the loop may not have
 * written the new hour's row yet, and a window ending with an empty hour would draw a gap that is not one.
 */
export const POSITIONING_HOUR_GRACE_MS = 2 * 60_000;

/** How long a total history is served before it is read again (s): the loop rewrites the hour's rows every 5 minutes at most. */
export const POSITIONING_HISTORY_TTL_S = 60;
/** How long a coin's history is served before it is read again (s). */
export const POSITIONING_COIN_TTL_S = 300;
/** A copy is kept this long in Redis, so a busy moment or a failed read can still serve the last one. */
export const POSITIONING_HISTORY_KEEP_S = 6 * 3_600;
/** A series is `stale` once older than this many times its TTL. */
export const POSITIONING_HISTORY_STALE_AFTER_TTLS = 2;
/** At most this many history reads run at once in a process (the pool of the pages is shared with other pages). */
export const POSITIONING_HISTORY_CONCURRENCY = 2;
/** A history read ends after this long (ms). */
export const POSITIONING_HISTORY_TIMEOUT_MS = 8_000;

export const positioningHistoryKey = (hours: number): string => `perps:positioning:history:${hours}:v1`;
export const positioningCoinKey = (coin: string, hours: number): string => `perps:positioning:coin:${coin}:${hours}:v1`;

/* ---- The two leaderboards (scheduler views, computed only while someone looks) ---- */

/** The rows of a traders' leaderboard the page lists: one page of the provider's ranking. */
export const POSITIONING_LEADERBOARD_ROWS = 100;
/** The scheduler's view of one ranking (`window` and `by`): it moves every 5 minutes (7 d, 30 d) or every hour (all time), the page needs no more. */
export const positioningLeaderboardViewKey = (window: string, by: string): string => `perps:positioning:leaderboard:${window}:${by}:v1`;
export const POSITIONING_LEADERBOARD_ACTIVE_S = 3_600;
/** The HIP-3 traders' leaderboard moves about every 5 minutes; the shared copy of the old route lasts 120 s. */
export const POSITIONING_HIP3_VIEW_KEY = 'perps:positioning:hip3-leaderboard:v1';
export const POSITIONING_HIP3_ACTIVE_S = 120;
/** Never kept warm: a view nobody asks for is not computed. */
export const POSITIONING_LEADERBOARD_IDLE_S = 0;
/** A leaderboard is `stale` once older than this many of its periods. */
export const POSITIONING_LEADERBOARD_STALE_AFTER_PERIODS = 2;

/**
 * The native volume of the cohort's candidates (Positioning checkup 3): the lists rank wallets on their volume of
 * every DEX, the loop reads their native positions only, so a wallet that trades HIP-3 alone sat in the cohort with
 * nothing native. Once an hour each candidate's last 24 hours are read coin by coin and the native part is kept.
 */
export const POSITIONING_NATIVE_KEY = 'positioning:native-volume:v1';
/** How often the candidates are read again, and how long the copy is trusted (a copy past it is ignored). */
export const POSITIONING_NATIVE_EVERY_MS = 3_600_000;
export const POSITIONING_NATIVE_TRUST_MS = 3 * POSITIONING_NATIVE_EVERY_MS;
export const POSITIONING_NATIVE_KEEP_S = 6 * 3_600;
/** The coins a read returns at most (the provider's cap): a native coin past the 100 most traded is not counted. */
export const POSITIONING_NATIVE_COINS_LIMIT = 100;
/** Reads in flight at once, and the first run's delay after the start-up burst. */
export const POSITIONING_NATIVE_CONCURRENCY = 2;
export const POSITIONING_NATIVE_FIRST_DELAY_MS = 120_000;
export const POSITIONING_NATIVE_LOCK = 'poll:perps-positioning:native-volume';
export const POSITIONING_NATIVE_LOCK_TTL_S = 600;
