import type { LiquidationsMarketWindow, LiquidationsPeriod } from '../contracts/perps/liquidations';

/**
 * Parameters of the Liquidations tab of the Perpetuals section: what each
 * period and window reads, how its figures are cut, and what the scheduler
 * and the caches are named. Keys carry a `v1` that is bumped when the shape of
 * what they hold changes, so a deploy never reads the old shape.
 */

/** What each period reads: its length, the width of its timeline bars, and how the scheduler keeps it. */
export interface PeriodConfig {
  hours: number;
  /** Width of a timeline bar. */
  stepMinutes: number;
  /** Seconds between two computations while the page is open, and while nobody looks. */
  activeS: number;
  idleS: number;
  /** The 30 day pass reads the most rows: one such view at a time. */
  heavy: boolean;
}

export const LIQUIDATIONS_PERIODS: Record<LiquidationsPeriod, PeriodConfig> = {
  '1h': { hours: 1, stepMinutes: 1, activeS: 60, idleS: 300, heavy: false },
  '24h': { hours: 24, stepMinutes: 30, activeS: 60, idleS: 300, heavy: false },
  '7d': { hours: 7 * 24, stepMinutes: 60, activeS: 120, idleS: 900, heavy: false },
  '30d': { hours: 30 * 24, stepMinutes: 240, activeS: 600, idleS: 3_600, heavy: true },
};

/** The windows of one market, the width of their timeline bars, and how long a figure is kept before it is read again (s). */
export const LIQUIDATIONS_MARKET_WINDOWS: Record<LiquidationsMarketWindow, { hours: number; stepMinutes: number; ttlS: number }> = {
  '24h': { hours: 24, stepMinutes: 30, ttlS: 60 },
  '7d': { hours: 7 * 24, stepMinutes: 60, ttlS: 300 },
  '30d': { hours: 30 * 24, stepMinutes: 240, ttlS: 300 },
};

/** Thresholds between the size classes, dollars: `[0, 10)`, `[10, 100)` ... `[1 000 000, ∞)`. */
export const SIZE_BOUNDS_USD: readonly number[] = [10, 100, 1_000, 10_000, 100_000, 1_000_000];
/** A calendar minute needs this much liquidated to be listed (the default of the `liq_cascade` alert). */
export const CASCADE_FLOOR_USD = 1_000_000;
export const CASCADE_LIMIT = 20;
export const CASCADE_MINUTE_MS = 60_000;
/** The largest events listed per scope, and for one market. */
export const TOP_LIMIT = 20;
export const MARKET_TOP_LIMIT = 10;

/** The scheduler's views: one per period, and the list of markets that had a row in the last 30 days. */
export const liquidationsViewKey = (period: LiquidationsPeriod): string => `perps:liquidations:${period}:v1`;
export const LIQUIDATIONS_COINS_VIEW_KEY = 'perps:liquidations:coins:v1';
/** The list of markets is read again this often while a route validates against it (s), and this often when nobody does. */
export const LIQUIDATIONS_COINS_ACTIVE_S = 300;
export const LIQUIDATIONS_COINS_IDLE_S = 3_600;
/** How far back a market counts as "seen" (hours): a delisted market still answers for this long. */
export const LIQUIDATIONS_SEEN_HOURS = 30 * 24;

/** One market's figures in Redis: `<window>:<market>`. Kept past their TTL so a busy moment can serve the last copy. */
export const liquidationsMarketKey = (window: LiquidationsMarketWindow, market: string): string => `perps:liquidations:market:${window}:${market}:v2`;
export const LIQUIDATIONS_MARKET_KEEP_S = 24 * 3_600;
/** At most this many market queries run at once in a process (the pool of the pages is shared with the launchpad lists). */
export const LIQUIDATIONS_MARKET_CONCURRENCY = 2;
/** A market query ends after this long (ms). */
export const LIQUIDATIONS_MARKET_TIMEOUT_MS = 5_000;
/**
 * The recording of liquidations is late once the latest event of the whole table is older than this
 * (ms). It is never judged on one market, which can be quiet for hours.
 */
export const LIQUIDATIONS_FEED_LATE_AFTER_MS = 15 * 60_000;
/** The time of the table's latest event is read at most this often by a process (ms). */
export const LIQUIDATIONS_FEED_MEMO_MS = 60_000;
/** A market snapshot older than this is not used for `liqToOi` (ms). */
export const LIQUIDATIONS_OI_MAX_AGE_MS = 10 * 60_000;
