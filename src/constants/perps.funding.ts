import type { FundingWindow } from '../contracts/perps/funding';

/**
 * Parameters of the Funding tab of the Perpetuals section: the windows its averages cover, how much of a
 * window must be known before a figure is shown, the lists' sizes, and how the scheduler keeps the history.
 */

/** The windows of the per-market averages and what each is made of: a count of UTC hours, the hour in progress included. */
export const FUNDING_WINDOWS: Record<FundingWindow, { hours: number }> = {
  '24h': { hours: 24 },
  '7d': { hours: 7 * 24 },
  '30d': { hours: 30 * 24 },
};
export const FUNDING_WINDOW_KEYS = Object.keys(FUNDING_WINDOWS) as FundingWindow[];

/** The windows whose sign changes are listed: a flip between the two ends of a month says little. */
export const FUNDING_FLIP_WINDOWS = ['24h', '7d'] as const;

/**
 * A window's figure needs this share of its hours to have a value (80 %): an average over a handful of
 * hours would look like a month. Below it the figure is null and the coverage is reported.
 */
export const FUNDING_COVERAGE_FLOOR = 0.8;

/** Length of the highest and lowest lists. */
export const FUNDING_LIST_SIZE = 10;
/** The markets that make the "largest share" of the dollars paid per day. */
export const FUNDING_PAID_TOP = 10;
/** The sign-flip lists keep this many markets, the largest open interest first; the count says how many there are. */
export const FUNDING_FLIPS_LIST_SIZE = 50;

/**
 * Two listings of one ticker are one asset only when their mark prices agree to this much (a fraction of the
 * lower price). On the recorded reading the real pairs differ by 2.6 % at most and the two tickers that are
 * not the same asset by 1,756 % and more.
 */
export const FUNDING_PAIR_PRICE_TOLERANCE = 0.1;

/** The history view of the scheduler: one statement over the hourly table, all markets, all windows. */
export const FUNDING_HISTORY_VIEW_KEY = 'perps:funding:history:v1';
/**
 * Seconds between two computations while the Funding tab is open, and when nobody looks. The table moves
 * every 5 minutes (the sampler), so a faster period would only read the same rows again.
 */
export const FUNDING_HISTORY_ACTIVE_S = 300;
export const FUNDING_HISTORY_IDLE_S = 1_800;
/** The history is `stale` once older than this many of its active periods. */
export const FUNDING_HISTORY_STALE_AFTER_PERIODS = 2;
/** The statement returns at most this many markets: the registry holds about 360, delisted markets of the last 30 days included. */
export const FUNDING_DIGEST_MAX_MARKETS = 1_000;
/** `readFundingGrid` takes at most this many markets: the heat grid has 60, the bound is a guard against a caller's mistake. */
export const FUNDING_GRID_MAX_MARKETS = 200;
