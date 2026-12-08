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

/** The registrations digest: parsed rows of the perp deploy feed (`/market/auction/perp`'s source), kept by a loop. */
export const HIP3_REGISTRATIONS_KEY = 'hip3:registrations:v1';
/** One writer across instances: whoever holds the lock reads the feed, the others serve the Redis copy. */
export const HIP3_REGISTRATIONS_LOCK = 'poll:hip3:registrations';
/** The feed is read again this often (ms): a registration is an act of a deployer, about 25 a month, failed attempts included. */
export const HIP3_REGISTRATIONS_EVERY_MS = 5 * MINUTE_MS;
/** A copy read more than three times its cadence ago is `stale`. */
export const HIP3_REGISTRATIONS_STALE_AFTER_MS = 3 * HIP3_REGISTRATIONS_EVERY_MS;
/** The copy outlives a long outage of the feed by a day (s): past it the block says there is no copy. */
export const HIP3_REGISTRATIONS_REDIS_TTL_S = 24 * 3_600;
/** The copy in Redis is read again at most this often per process (ms). */
export const HIP3_REGISTRATIONS_READ_MEMO_MS = 30_000;
/** The most rows the digest keeps (the oldest are dropped and the answer says so): 301 exist after 13 months, so this is about 7 years. */
export const HIP3_REGISTRATIONS_MAX_ROWS = 2_000;
/** Rows of one page of `GET /hip3/registrations`. */
export const HIP3_REGISTRATIONS_PAGE_SIZE = 50;
/** The last page a request may name: the digest cannot hold more rows than this many pages. */
export const HIP3_REGISTRATIONS_MAX_PAGE = Math.ceil(HIP3_REGISTRATIONS_MAX_ROWS / HIP3_REGISTRATIONS_PAGE_SIZE);
/** Successful registrations the Overview lists (the mockup's panel shows six). */
export const HIP3_REGISTRATIONS_LATEST = 6;
/** The "last 30 days" of the Overview's registrations counts (ms), back from the digest's read time. */
export const HIP3_REGISTRATIONS_RECENT_MS = 30 * 86_400_000;
/** The windows of `GET /hip3/registrations`, in milliseconds back from the digest's read time; `all` has none. */
export const HIP3_REGISTRATION_WINDOW_MS: Readonly<Record<'30d' | '90d' | 'all', number | null>> = { '30d': HIP3_REGISTRATIONS_RECENT_MS, '90d': 90 * 86_400_000, all: null };

/** The deploy auction copy: the last read of Hyperliquid's auction state and the data indexer's history read with it, kept by a loop. */
export const HIP3_AUCTION_KEY = 'hip3:auction:v1';
/** One writer across instances: whoever holds the lock reads Hyperliquid and the data indexer, the others serve the Redis copy. */
export const HIP3_AUCTION_LOCK = 'poll:hip3:auction';
/**
 * The state is read again when the copy is this old (ms). The loop looks every 60 s (`REFERENCE_TICK_MS`), so 90 s
 * means a read at every second look: exactly every 2 minutes. A limit of exactly 120 s would skip a look whenever a
 * pass began a few milliseconds late, and read every 3 minutes at random. The price between two reads is a function
 * of the four numbers of the state (`auctionPriceAt`), so nothing is lost by reading this seldom: only a take or a
 * new slot changes them.
 */
export const HIP3_AUCTION_EVERY_MS = 90_000;
/** Around the end of a slot the state is read at every look (45 s is under the 60 s tick) for this long, until a new slot is seen. */
export const HIP3_AUCTION_BOUNDARY_EVERY_MS = 45_000;
export const HIP3_AUCTION_BOUNDARY_WINDOW_MS = 3 * MINUTE_MS;
/** A copy read more than three of the 2-minute reads ago is `stale`. */
export const HIP3_AUCTION_STALE_AFTER_MS = 6 * MINUTE_MS;
/** The copy outlives a long outage of Hyperliquid by six hours (s): past it the block says there is no copy. */
export const HIP3_AUCTION_REDIS_TTL_S = 6 * 3_600;
/** The copy in Redis is read again at most this often per process (ms). */
export const HIP3_AUCTION_READ_MEMO_MS = 15_000;

/** The price of the auction never falls under this (HYPE): the rule of the auction, not a field of any source (the data indexer's `floor_price_hype` is 0). */
export const HIP3_AUCTION_FLOOR_HYPE = 500;
/** A slot that was taken starts the next one at this many times its cleared price; an expired one starts it at the floor. Recorded on 19 of 19 consecutive pairs. */
export const HIP3_AUCTION_START_FACTOR = 2;
/**
 * The rule's price and Hyperliquid's `currentGas` of the same read may differ by this much (HYPE) before the answer
 * switches to Hyperliquid's number. The price moves 0.0045 HYPE a second, so this is 11 seconds of clock difference;
 * the two agreed to 0.0013 on the recorded read.
 */
export const HIP3_AUCTION_FORMULA_TOLERANCE_HYPE = 0.05;

/** Rows the history read asks for (the provider's `limit`; 100 slots are about 130 days). The answer slices 20, 50 or 100 of them. */
export const HIP3_AUCTION_HISTORY_LIMIT = 100;
/** The history is read again when a new slot has begun, and anyway this often (ms). */
export const HIP3_AUCTION_HISTORY_SAFETY_MS = 6 * 3_600_000;
/** A history read more than two safety intervals ago is `stale`. */
export const HIP3_AUCTION_HISTORY_STALE_AFTER_MS = 2 * HIP3_AUCTION_HISTORY_SAFETY_MS;
/** When the slot that just ended is not in the history yet, it is read again this often (ms), at most `HIP3_AUCTION_HISTORY_CATCH_UPS` times per slot. */
export const HIP3_AUCTION_HISTORY_CATCH_UP_MS = 15 * MINUTE_MS;
export const HIP3_AUCTION_HISTORY_CATCH_UPS = 8;
/** After a failed history read the next try waits this long (ms), so a provider that is down is not asked at every pass. */
export const HIP3_AUCTION_HISTORY_RETRY_MS = 10 * MINUTE_MS;

/**
 * The DEX registry copy: for each DEX Hyperliquid's `perpDexStatus` (the net deposit) and for each distinct deployer
 * `delegatorSummary` (the stake), kept by a loop with a read time of its own on every entry.
 */
export const HIP3_REGISTRY_KEY = 'hip3:registry:v1';
/** One writer across instances: whoever holds the lock reads Hyperliquid, the others serve the Redis copy. */
export const HIP3_REGISTRY_LOCK = 'poll:hip3:registry';
/** A pass starts when the copy is this old (ms): a net deposit and a stake move by deposits and withdrawals, not by the minute. */
export const HIP3_REGISTRY_EVERY_MS = 3_600_000;
/**
 * After a pass that left a call unread (a failure, or the weight gate), the next look is this long after it (ms), and
 * reads only the entries that are due: a transient failure heals in ten minutes instead of an hour, and an entry that
 * always fails costs one call (20 weight) every ten minutes, not a whole pass.
 */
export const HIP3_REGISTRY_RETRY_MS = 10 * MINUTE_MS;
/**
 * An entry is read again by a pass when its own read is older than this (ms). The entries of a pass are read minutes
 * apart, so at the next pass the last ones are a few minutes younger than the first: half the cadence keeps them all
 * due in a normal pass and keeps a retry pass off the entries just read.
 */
export const HIP3_REGISTRY_DUE_AFTER_MS = HIP3_REGISTRY_EVERY_MS / 2;
/** Between two calls of a pass (ms): 19 calls take about 6 minutes, and no minute holds more than 3 of them (60 weight). */
export const HIP3_REGISTRY_CALL_SPACING_MS = 20_000;
/** A pass that sees this many calls fail in a row stops: Hyperliquid is not answering, and a failed call still spends weight. */
export const HIP3_REGISTRY_MAX_CONSECUTIVE_FAILURES = 2;
/** An entry read more than three cadences ago is `stale` (each entry has its own read time). */
export const HIP3_REGISTRY_STALE_AFTER_MS = 3 * HIP3_REGISTRY_EVERY_MS;
/** The copy outlives a long outage of Hyperliquid by six hours (s): past it the block says there is no copy. */
export const HIP3_REGISTRY_REDIS_TTL_S = 6 * 3_600;
/** The copies the reference reader serves (registry, caps, limits) are read again from Redis at most this often per process (ms). */
export const HIP3_REFERENCE_READ_MEMO_MS = 30_000;
