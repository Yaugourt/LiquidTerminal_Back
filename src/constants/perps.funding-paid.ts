/**
 * Parameters of the tail reads that fill `perp_market_hourly.funding_paid` (R-F1 for the native markets,
 * R-F2 for the HIP-3 ones): when a payment is read, how much of the past one call reads, how many calls one
 * pass makes, and how far apart. Off by default (`PERPS_FUNDING_PAID_ENABLED=true` turns them on).
 */

/** A payment is read this long after its hour (ms): Hyperliquid stamps it 0 to 147 ms after the hour, the indexer needs a moment more. */
export const FUNDING_PAID_SETTLE_MS = 60_000;

/** One call reads at most this many hourly rates of a native market (HypeDexer: 2 credits + 1 per 10 rows, so 3). */
export const FUNDING_PAID_NATIVE_TAIL = 6;
/** One call reads at most this many hourly rates of a HIP-3 market (Hyperliquid: 20 weight + 1 per 20 rows, so 20). */
export const FUNDING_PAID_HIP3_TAIL = 8;

/**
 * The paid rates a market is behind by are read from its last stored one, but never from further back than
 * this many hours before the newest payment: a longer gap is the job of the one-off backfill, not of an hourly
 * tail (a loop switched on after a month would otherwise spend a month of calls in one go).
 */
export const FUNDING_PAID_MAX_GAP_HOURS = 48;

/** The HIP-3 markets read every hour: the largest by open interest. The others are read every `FUNDING_PAID_SLOW_EVERY_HOURS`. */
export const FUNDING_PAID_HIP3_HOT_MARKETS = 40;
export const FUNDING_PAID_SLOW_EVERY_HOURS = 6;

/** How often a loop looks at what is due. Most ticks end at once: the hour is already complete in this process. */
export const FUNDING_PAID_TICK_MS = 60_000;
/** Calls one pass makes at most: the rest waits for the next tick, so the 179 native markets are read in three minutes, not one burst. */
export const FUNDING_PAID_NATIVE_CALLS_PER_PASS = 60;
export const FUNDING_PAID_HIP3_CALLS_PER_PASS = 16;
/** Pause between two calls of a pass (ms): HypeDexer's burst limit is shared with every caller; Hyperliquid's weight is gated on top of this. */
export const FUNDING_PAID_NATIVE_SPACING_MS = 250;
export const FUNDING_PAID_HIP3_SPACING_MS = 3_000;
/** This many failed calls in a row end the pass: the upstream is down, the next tick tries again. */
export const FUNDING_PAID_MAX_CONSECUTIVE_FAILURES = 5;
/** A market whose call failed is left alone this long (ms). */
export const FUNDING_PAID_FAILED_RETRY_MS = 10 * 60_000;

export const FUNDING_PAID_NATIVE_LOCK = 'poll:perps-funding-paid:hypedexer';
export const FUNDING_PAID_HIP3_LOCK = 'poll:perps-funding-paid:hyperliquid';
/** A pass lasts a minute at most; the lock is renewed while it runs, so this is only how long a dead process keeps it. */
export const FUNDING_PAID_LOCK_TTL_S = 120;

/** `source` of a row these loops create (the column holds 12 characters). */
export const FUNDING_PAID_SOURCE_HYPEDEXER = 'hd_paid';
export const FUNDING_PAID_SOURCE_HYPERLIQUID = 'hl_paid';
