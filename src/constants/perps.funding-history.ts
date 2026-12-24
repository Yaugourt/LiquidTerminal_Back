import type { FundingHeatDays, FundingHistoryDays } from '../contracts/perps/funding-history';

/**
 * Parameters of the Funding tab's two history routes: the heat grid (`GET /perps/funding/heat`) and one
 * market's hourly series (`GET /perps/funding/history`). Keys carry a `v1` that is bumped when the shape of
 * what they hold changes, so a deploy never reads the old shape.
 */

/** The windows of the heat grid, in days. The table keeps 400. */
export const FUNDING_HEAT_DAYS: readonly FundingHeatDays[] = [7, 14];
export const FUNDING_HEAT_DEFAULT_DAYS: FundingHeatDays = 14;
/** The grid shows the largest markets by open interest at the moment the view is computed. */
export const FUNDING_HEAT_MARKETS = 60;

/** The scheduler's view of the grid: one statement over the hourly table, always the longest window. */
export const FUNDING_HEAT_VIEW_KEY = 'perps:funding:heat:v1';
/**
 * Seconds between two computations. The grid's newest hour closes once an hour and the paid rates of it are
 * stored a few minutes later, so a faster period would read the same rows again. Kept warm when nobody looks,
 * so the first visitor finds a copy.
 */
export const FUNDING_HEAT_ACTIVE_S = 3_600;
export const FUNDING_HEAT_IDLE_S = 3_600;
/** The grid is `stale` once older than this many periods. */
export const FUNDING_HEAT_STALE_AFTER_PERIODS = 2;
/** The grid's statement ends after this long (ms): 60 markets x 336 hours is about 20,000 rows. */
export const FUNDING_HEAT_TIMEOUT_MS = 15_000;

/** The windows of a market's series, in days: a week, two weeks, 30 days and 90. The table keeps 400 days. */
export const FUNDING_HISTORY_DAYS: readonly FundingHistoryDays[] = [7, 14, 30, 90];
export const FUNDING_HISTORY_DEFAULT_DAYS: FundingHistoryDays = 30;

/**
 * How long a series is served before it is read again (s). A closed hour never changes but its paid rate
 * arrives a few minutes after the hour; the longer the window, the more a read costs, the longer it is kept.
 */
export const FUNDING_SERIES_TTL_S: Record<FundingHistoryDays, number> = { 7: 300, 14: 300, 30: 600, 90: 900 };
/** A copy is kept this long in Redis, so that a busy moment or a failed read can still serve the last one. */
export const FUNDING_SERIES_KEEP_S = 6 * 3_600;
/** A series is `stale` once older than this many times its TTL. */
export const FUNDING_SERIES_STALE_AFTER_TTLS = 2;
/** At most this many series reads run at once in a process (the pool of the pages is shared with the other histories and the launchpad lists). */
export const FUNDING_SERIES_CONCURRENCY = 2;
/** A series read ends after this long (ms). */
export const FUNDING_SERIES_TIMEOUT_MS = 8_000;

/** Where a series is kept: `<market>:<days>`. The key space is the markets of the snapshot times four windows. */
export const fundingSeriesKey = (market: string, days: number): string => `perps:funding:series:${market}:${days}:v1`;
