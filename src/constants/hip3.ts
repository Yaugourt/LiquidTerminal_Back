/**
 * Parameters of the HIP-3 section: the bound on DEX codes, how often its inputs are looked at again, when a copy
 * is old, and the thresholds of the figures. Nothing here starts a read: the section only reads copies the
 * Perpetuals loops and the HIP-3 universe loop keep.
 */

const MINUTE_MS = 60_000;

/**
 * DEX codes a free `:dex` parameter may name. Ten exist today; the bound keeps the key space of any cache keyed
 * by DEX at a fixed size however many a request invents.
 */
export const HIP3_DEX_MAX = 64;

/** The oracle gap a market is counted "over" at, in basis points. */
export const HIP3_GAP_THRESHOLD_BP = 50;

/**
 * The shared `allPerpMetas` copy is read by the universe loop every minute and kept fresh for 5 minutes
 * (`PERP_METAS_FRESH_MS`): older than three of those is `stale`. The copy leaves memory after 30 minutes, then the
 * collateral, growth mode and fee scale are not known.
 */
export const HIP3_METAS_STALE_AFTER_MS = 15 * MINUTE_MS;

/** The spot token names (a DEX's collateral is a spot token) are read again from Redis this often (ms): tokens are only ever added. */
export const HIP3_COLLATERAL_MEMO_MS = 10 * MINUTE_MS;
/** After a failed read of them, the next try waits this long (ms). */
export const HIP3_COLLATERAL_RETRY_MS = MINUTE_MS;
/** The spot poller's copy of `spotMeta` and the spot contexts (the same key `SpotCoinNameService` reads). */
export const HIP3_SPOT_RAW_KEY = 'spot:raw_data';
