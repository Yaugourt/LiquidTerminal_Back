import type { LiquidityHistoryHours } from '../contracts/perps/liquidity';

/**
 * Parameters of the Liquidity tab of the Perpetuals section: which depth bands are measured, which markets are
 * read how often and how fast, what a pass may spend of Hyperliquid's weight, how a row is kept and written to
 * the hourly table, and what a history request may ask for. Keys carry a `v1` that is bumped when the shape of
 * what they hold changes, so a deploy never reads the old shape.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/* ---- What a book gives ---- */

/** The depth bands, in basis points from the mid. */
export const LIQUIDITY_BANDS_BP = [10, 50, 100] as const;
export type LiquidityBandBp = (typeof LIQUIDITY_BANDS_BP)[number];

/**
 * An `l2Book` answers at most this many levels a side (recorded: 20 and 20 on all 57 books of 2026-12-07). A side
 * with fewer holds every level the market has, so it reaches any band; a side with exactly this many may be cut.
 */
export const LIQUIDITY_LEVELS_PER_SIDE = 20;

/**
 * An aggregated book is asked for a width that makes its 20 buckets reach the band it is read for: the "wide" book
 * must reach 105 bp (buckets of 5.25 bp or more, 20 of them), the "near" book 10.5 bp (0.525 bp or more). A bucket
 * is 10^(e - nSigFigs + 1) (times the mantissa 2 or 5 at five figures) for a price of magnitude 10^e, so its width in
 * basis points depends on the price's leading digits: that is why the grain is chosen per market, from its exact book.
 */
export const LIQUIDITY_WIDE_BP = 5.25;
export const LIQUIDITY_NEAR_BP = 0.525;

/** A level exactly on a band's edge counts: a distance is a float, and 10 bp computed as 10.000000000000009 must not leave it out. */
export const LIQUIDITY_EDGE_TOLERANCE_BP = 1e-9;

/* ---- Which markets, how often, how fast ---- */

/** The first tier: the order-cost markets plus the largest by open interest, up to this many. Read every 5 minutes. */
export const LIQUIDITY_TIER_A_SIZE = 48;
export const LIQUIDITY_TIER_A_PERIOD_MS = 5 * MINUTE_MS;
/** Every other market: read once an hour. */
export const LIQUIDITY_REST_PERIOD_MS = HOUR_MS;
/** A row older than this many periods of its tier is `stale`. */
export const LIQUIDITY_STALE_AFTER_PERIODS = 2;

/**
 * The least time between two `l2Book` calls of the loop (to either source), whatever the tier: one call at a time, so
 * the calls of a pass are spread. Read from Hyperliquid alone (`PERPS_LIQUIDITY_SOURCE=hyperliquid`) the loop's own peak
 * is `2 weight / 1 s` = 120 weight a minute; the average at three calls a market is 89 a minute (docs/DATA_BUDGET.md
 * BU-HL-22), so the loop is busy about three quarters of the time. Through the relay this pace spends no weight.
 */
export const LIQUIDITY_CALL_SPACING_MS = 1_000;
/**
 * The least time between two Hyperliquid `l2Book` calls while the data indexer's relay is down (the loop's degraded
 * mode): one call every 2 seconds is 30 calls and 60 weight a minute at most, against 120 with the 1-second pace of a
 * loop that reads Hyperliquid alone. The tier A markets keep their 5-minute pace on it (1,563 calls an hour on the
 * recorded call counts, 1,728 at the cap of 3 a market, against the 1,800 the pace allows); the other markets are not
 * read from Hyperliquid at all in that mode.
 */
export const LIQUIDITY_FALLBACK_SPACING_MS = 2_000;
/** Where the loop reads first: `relay` (the default) or `hyperliquid` (today's behaviour). */
export const PERPS_LIQUIDITY_SOURCE_ENV = 'PERPS_LIQUIDITY_SOURCE';
/** How often the loop looks at what is due. A tick that finds nothing due costs a comparison. */
export const LIQUIDITY_TICK_MS = 15_000;
/** A market whose read failed is left alone this long, doubled for each failure in a row, up to the maximum. */
export const LIQUIDITY_FAILED_RETRY_MS = 3 * MINUTE_MS;
export const LIQUIDITY_FAILED_RETRY_MAX_MS = HOUR_MS;
/** One pass reads at most this many markets, then lets go of the lock: the next tick (15 s later) takes the next ones, and the market list is looked at again. */
export const LIQUIDITY_MAX_MARKETS_PER_PASS = 60;
/** This many failed market reads in a row end the pass (the upstream is down: the next tick tries again). */
export const LIQUIDITY_MAX_CONSECUTIVE_FAILURES = 5;
/** One writer across instances; renewed while the loop works. */
export const LIQUIDITY_LOCK = 'poll:perps-liquidity:books';
export const LIQUIDITY_LOCK_TTL_S = 120;

/* ---- What the loop keeps ---- */

/** One row per market, so a read of one market never rewrites the others. */
export const liquidityRowKey = (market: string): string => `perps:liquidity:row:${market}:v1`;
/** The rows outlive a missed pass by a day: Hyperliquid down shows the last pass with its time, not an empty page. */
export const LIQUIDITY_ROW_KEEP_S = 24 * 3_600;
/** The tier A list of the UTC day. */
export const LIQUIDITY_TIER_KEY = 'perps:liquidity:tier:v1';
export const LIQUIDITY_TIER_KEEP_S = 3 * 24 * 3_600;
/** A request reads the rows from Redis at most this often per process. */
export const LIQUIDITY_COPY_MEMO_MS = 10_000;

/* ---- The paid order-cost read of the extra tier A markets (R-L3) ---- */

/** The scheduler's view of the order cost of the tier A markets that the Overview's eight do not cover. */
export const PERPS_LIQUIDITY_COST_VIEW_KEY = 'perps:liquidity:cost-extended:v1';
/** Read again this often while the tab is open (s); never when nobody looks, so nothing is billed for a tab nobody watches. */
export const PERPS_LIQUIDITY_COST_ACTIVE_S = 15 * 60;
export const PERPS_LIQUIDITY_COST_IDLE_S = 0;

/* ---- The hourly table ---- */

/** A row older than this is deleted by the daily job. */
export const LIQUIDITY_KEEP_DAYS = 400;
export const LIQUIDITY_DELETE_BATCH = 10_000;
/** Batches one retention run may take: a bound, never reached (400 days hold about 3.5 M rows). */
export const LIQUIDITY_MAX_BATCHES = 1_000;
export const LIQUIDITY_RETENTION_LOCK = 'poll:perps-liquidity:retention';
export const LIQUIDITY_RETENTION_LOCK_TTL_S = 300;
/** The column widths of the market id: a longer one would fail a whole batch. */
export const LIQUIDITY_MARKET_ID_MAX_LENGTH = 40;
/**
 * A market's row of an hour is written when it has none yet, and once more by the first read at or after this
 * minute of the hour (the close sample), so a 5-minute market is written twice an hour, not twelve times, and the
 * stored row is within 10 minutes of the hour's end like the other hourly tables. A market read once an hour is
 * written once. Dead rows: one per tier A market and hour (1,152 a day for 48 markets).
 */
export const LIQUIDITY_CLOSE_SAMPLE_AFTER_MS = 50 * MINUTE_MS;

/* ---- History: `GET /perps/liquidity/history` ---- */

/** The windows a history request may ask for, in hours: a day, a week, 30 days. */
export const LIQUIDITY_HISTORY_HOURS: readonly LiquidityHistoryHours[] = [24, 168, 720];
export const LIQUIDITY_HISTORY_DEFAULT_HOURS: LiquidityHistoryHours = 168;
export const LIQUIDITY_HISTORY_STEP_MS = HOUR_MS;
/** How long a series is served before it is read again (s): a closed hour never changes. */
export const LIQUIDITY_HISTORY_TTL_S: Record<LiquidityHistoryHours, number> = { 24: 300, 168: 300, 720: 600 };
export const LIQUIDITY_HISTORY_KEEP_S = 6 * 3_600;
export const LIQUIDITY_HISTORY_STALE_AFTER_TTLS = 2;
/** At most this many history reads run at once in a process. */
export const LIQUIDITY_HISTORY_CONCURRENCY = 2;
export const LIQUIDITY_HISTORY_TIMEOUT_MS = 8_000;
export const liquidityHistoryKey = (market: string, hours: number): string => `perps:liquidity:history:${market}:${hours}:v1`;
