import type { OiHistoryHours, OiWindow } from '../contracts/perps/oi';

/**
 * Parameters of the Open interest tab of the Perpetuals section: the look-back of each change, the lists'
 * sizes and thresholds, how the scheduler keeps the samples the changes are made from, and what a history
 * request may ask for and how its answers are kept. Keys carry a `v1` that is bumped when the shape of what
 * they hold changes, so a deploy never reads the old shape.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** How far back each change looks, in whole hours. */
export const OI_WINDOWS: Record<OiWindow, { hours: number }> = {
  '1h': { hours: 1 },
  '24h': { hours: 24 },
  '7d': { hours: 7 * 24 },
};
export const OI_WINDOW_KEYS = Object.keys(OI_WINDOWS) as OiWindow[];

/**
 * When the row labelled `hh:00` was read: the sampler rewrites the hour's row every 5 minutes and the last
 * good sample wins, so a closed hour holds the state at about `hh:55`. A change picks the row whose sample
 * is nearest to the moment it looks back to, which is why the label is shifted by this much.
 */
export const OI_LABEL_SAMPLED_AFTER_MS = 55 * MINUTE_MS;
/** A sample stands for a moment when it was read within 90 minutes of it: with hourly rows, the usual row or its next neighbour either side. */
export const OI_SAMPLE_TOLERANCE_MS = 90 * MINUTE_MS;

/** The scheduler's view of the samples: one statement over a dozen hours of the hourly table. */
export const OI_SAMPLES_VIEW_KEY = 'perps:oi:samples:v2';
/** Seconds between two computations while the Open interest tab is open, and when nobody looks (the table moves every 5 minutes). */
export const OI_SAMPLES_ACTIVE_S = 300;
export const OI_SAMPLES_IDLE_S = 1_800;
/** The samples are `stale` once older than this many of their active periods. */
export const OI_SAMPLES_STALE_AFTER_PERIODS = 2;
/** The statement returns at most this many rows: about a dozen hours of at most `1,000` markets. */
export const OI_SAMPLES_MAX_ROWS = 20_000;

/** Length of the lists of the markets whose open interest moved most, up and down. */
export const OI_MOVERS_LIST_SIZE = 10;
/** Markets listed per window in the positions / price split. */
export const OI_SPLIT_LIST_SIZE = 10;
/** The HIP-3 markets closest to their cap that the cap list adds to the markets at it. */
export const OI_CAP_CLOSEST_SIZE = 20;
/** The `k` of "the k largest markets hold this much of the total". */
export const OI_CUMULATIVE_STEPS = [1, 3, 5, 10, 25, 50, 100] as const;

/** The size classes of a market's open interest, largest first: a market is in the first class whose floor it reaches. */
export const OI_SIZE_CLASSES = [
  { key: '1b+', minUsd: 1_000_000_000 },
  { key: '100m-1b', minUsd: 100_000_000 },
  { key: '10m-100m', minUsd: 10_000_000 },
  { key: '1m-10m', minUsd: 1_000_000 },
  { key: 'under-1m', minUsd: 0 },
] as const;

/** Classes of cap used, in percent, highest first (a market is in the first class whose floor it reaches). */
export const OI_CAP_PRESSURE_CLASSES = [
  { key: '80+', minPct: 80 },
  { key: '50-80', minPct: 50 },
  { key: '20-50', minPct: 20 },
  { key: '5-20', minPct: 5 },
  { key: 'under-5', minPct: 0 },
] as const;
/** "Above half": a market that has used at least this much of its cap, percent. */
export const OI_CAP_HALF_PCT = 50;

/* ---- History: `GET /perps/oi/history` ---- */

/** The windows a history request may ask for, in hours: a day, a week, 30 days, 90 days and a year. The table keeps 400 days. */
export const OI_HISTORY_HOURS: readonly OiHistoryHours[] = [24, 168, 720, 2160, 8760];
export const OI_HISTORY_DEFAULT_HOURS: OiHistoryHours = 168;
export const OI_HISTORY_STEP_MS = HOUR_MS;

/**
 * How long a series is served before it is read again (s). A closed hour never changes, so the only reason
 * to read again is that a new hour closed: the longer the window, the more a read costs, the longer it is kept.
 */
export const OI_HISTORY_TTL_S: Record<OiHistoryHours, number> = { 24: 300, 168: 300, 720: 600, 2160: 900, 8760: 900 };
/** A copy is kept this long in Redis, so that a busy moment or a failed read can still serve the last one. */
export const OI_HISTORY_KEEP_S = 6 * 3_600;
/** A series is `stale` once older than this many times its TTL. */
export const OI_HISTORY_STALE_AFTER_TTLS = 2;
/** At most this many history reads run at once in a process (the pool of the pages is shared with the launchpad lists). */
export const OI_HISTORY_CONCURRENCY = 2;
/** A history read ends after this long (ms). */
export const OI_HISTORY_TIMEOUT_MS = 8_000;

/** Where a series is kept: `<scope or market>:<hours>`. The key space is 3 scopes + the markets of the snapshot, times 5 windows. */
export const oiHistoryScopeKey = (scope: string, hours: number): string => `perps:oi:history:scope:${scope}:${hours}:v1`;
export const oiHistoryMarketKey = (market: string, hours: number): string => `perps:oi:history:market:${market}:${hours}:v1`;
