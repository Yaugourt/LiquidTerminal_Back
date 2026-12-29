/*
 * The gap between the spot and the perp price of HYPE, BTC, ETH and SOL (`SPOT_PERP_GAP_ENABLED`, `GET /spot/perp-gap`):
 * what is read, when, and how much it can spend (DATA_BUDGET BK-P-113, BU-HD-76).
 */

const HOUR_MS = 3_600_000;

/** The perp market, and the spot token (quoted in USDC) set against it. */
export const PERP_GAP_PAIRS = [
  { id: 'HYPE', token: 'HYPE' },
  { id: 'BTC', token: 'UBTC' },
  { id: 'ETH', token: 'UETH' },
  { id: 'SOL', token: 'USOL' },
] as const;
export type PerpGapId = (typeof PERP_GAP_PAIRS)[number]['id'];

/** The spot pairs as the spot poller keeps them. */
export const PERP_GAP_SPOT_COPY_KEY = 'spot:raw_data';

/** One key with no expiry: the closes of both sides, how far each pair is read and the tries. */
export const PERP_GAP_KEY = 'spot:perp-gap:v1';
export const PERP_GAP_LOCK = 'lock:spot:perp-gap';
export const PERP_GAP_LOCK_TTL_S = 120;
export const PERP_GAP_TICK_MS = 5 * 60_000;
/** An hour is read from this long after it ends. */
export const PERP_GAP_SETTLE_MS = 5 * 60_000;
/** Hours kept and served: the 7 days the perp price lines hold (BK-P-31). */
export const PERP_GAP_HOURS = 168;
/** Tries a UTC day, failed ones included: 4 pairs x 24 hours and a quarter more. A failed one waits. */
export const PERP_GAP_TRIES = { perDay: 120, retryMs: 15 * 60_000 } as const;
/** The newest compared hour of a healthy record is under 2 hours old; past this it is old. */
export const PERP_GAP_STALE_MS = 3 * HOUR_MS;
export const PERP_GAP_MEMO_MS = 30_000;
