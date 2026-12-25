/**
 * Parameters of the Spot section: what a spot token and a pair are, the rules of the figures, the copies its loops keep
 * and their cadences. A route only reads copies; the loops are the only code here that starts a read.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const SPOT_DAY_MS = 24 * HOUR_MS;

/** The token the site no longer lists: it is left out where the list is read, with every pair that has it as base or quote. */
export const SPOT_REMOVED_TOKEN_INDEX = 360;
/** Quote of most pairs and unit of every dollar figure. */
export const SPOT_USDC_TOKEN_INDEX = 0;
export const SPOT_HYPE_TOKEN_INDEX = 150;
/** HYPE's system address is not the one the index gives (`systemAddressOf`): HyperEVM's native coin has its own. */
export const SPOT_HYPE_SYSTEM_ADDRESS = '0x2222222222222222222222222222222222222222';

/** The deployers of bridged assets, as data: a page counts what it reads here. Lowercase. */
export const SPOT_BRIDGE_DEPLOYERS: ReadonlyArray<{ address: string; name: string }> = [
  { address: '0xf036a5261406a394bd63eb4df49c464634a66155', name: 'Unit' },
  { address: '0x207700bd207df757825f9193ef9c648c1c65e06a', name: 'Wagyu' },
];

/* The market cap rule (`services/spot/section/spot.market-cap.ts`). */
/** A token deployed less than this many days ago is "new" and has no cap. */
export const SPOT_NEW_TOKEN_DAYS = 60;
/** A largest holder with more than this share of the balances: no cap. */
export const SPOT_ONE_HOLDER_SHARE = 0.5;
/** The circulating supply "still counts" the system address's tokens when it is within this share of the total supply. */
export const SPOT_RESERVE_SUPPLY_GAP = 0.01;
/** A circulating supply this close (relative) to the technical maximum is the placeholder, less what was burnt. */
export const SPOT_PLACEHOLDER_TOLERANCE = 1e-6;

/* The spot poller's copy of `spotMetaAndAssetCtxs`. */
export const SPOT_RAW_KEY = 'spot:raw_data';
export const SPOT_RAW_AT_KEY = 'spot:raw_data:updated_at';
/** The poller writes every 2 s (20 to 60 s without its socket): older than this is `stale`. */
export const SPOT_MARKET_STALE_AFTER_MS = 3 * MINUTE_MS;
/** The other Redis copies are read again at most this often per process. */
export const SPOT_COPY_MEMO_MS = 15_000;

/* The token registry: who deployed each token, when and for how much (`spot.registry.service.ts`). */
export const SPOT_REGISTRY_KEY = 'spot:token-registry:v1';
export const SPOT_REGISTRY_TICK_MS = MINUTE_MS;

/* The holder checks behind the market cap (`spot.holder-checks.service.ts`). */
export const SPOT_HOLDER_CHECKS_KEY = 'spot:holder-checks:v1';
export const SPOT_HOLDER_CHECKS_LOCK = 'poll:spot:holder-checks';
/** One holder list at most per tick: a list is up to tens of MB. */
export const SPOT_HOLDER_CHECKS_TICK_MS = MINUTE_MS;
export const SPOT_HOLDER_CHECK_EVERY_MS = 4 * HOUR_MS;
export const SPOT_HOLDER_CHECK_RETRY_MS = 30 * MINUTE_MS;
/** A check older than this no longer verifies anything: the token reads `holders_unread`. */
export const SPOT_HOLDER_CHECK_MAX_AGE_MS = 48 * HOUR_MS;
export const SPOT_HOLDER_CHECKS_TTL_S = 7 * 24 * 60 * 60;

/* The daily volumes: the 1 day candles of every listed pair (`spot.daily.service.ts`). */
export const SPOT_DAILY_KEY = 'spot:daily:v1';
export const SPOT_DAILY_LOCK = 'poll:spot:daily';
export const SPOT_DAILY_TTL_S = 7 * 24 * 60 * 60;
export const SPOT_DAYS_KEPT = 60;
export const SPOT_DAILY_TICK_MS = MINUTE_MS;
/** Between two pairs: about 20 reads a minute, so a first fill of 350 pairs takes under 20 minutes. */
export const SPOT_DAILY_PACE_MS = 3_000;
/** The pause after a read Hyperliquid answered (weight 20 to 21): ten a minute, so that a relay outage costs about 200. */
export const SPOT_DAILY_FALLBACK_PACE_MS = 6_000;
/** The day that just ended is read this long after midnight UTC. */
export const SPOT_DAILY_CLOSE_MARGIN_MS = 5 * MINUTE_MS;
export const SPOT_DAILY_RETRY_MS = HOUR_MS;
/** The copy is written every this many pairs, so that a restart during a fill keeps what was read. */
export const SPOT_DAILY_SAVE_EVERY = 25;
/** The last complete day missing this long after midnight makes the block `stale`. */
export const SPOT_DAYS_LATE_AFTER_MS = HOUR_MS;

/* The Overview (`GET /spot/overview`). */
/** An answer is kept this long: the market copy changes every 2 s, the page polls less often. */
export const SPOT_OVERVIEW_MEMO_MS = 5_000;
export const SPOT_MOVER_FLOORS_USD = [10_000, 100_000] as const;
export const SPOT_MOVER_ROWS = 5;
export const SPOT_TOP_TOKENS = 10;
export const SPOT_TOP_SHARE_TOKENS = 5;
export const SPOT_LATEST_DEPLOYS = 8;

/* Fees: the cumulative counters of the public fee series. */
export const SPOT_FEES_WINDOW_S = 24 * 60 * 60;
/** The reading that starts the window may be this far from 24 h before the last one (the series has a point every 10 min). */
export const SPOT_FEES_WINDOW_SLACK_S = 20 * 60;
export const SPOT_FEES_STALE_AFTER_MS = 30 * MINUTE_MS;

/* The spot deploy auction. */
export const SPOT_AUCTION_FLOOR_HYPE = 500;
/** Deploy gas was paid in USDC before this instant, in HYPE from it. */
export const SPOT_HYPE_GAS_SINCE_MS = 1_748_277_000_047;
export const SPOT_AUCTION_SALES_WINDOW_MS = 30 * SPOT_DAY_MS;
export const SPOT_AUCTION_STALE_AFTER_MS = 5 * MINUTE_MS;
