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

/** A market counts as "over half" of its open interest cap at this share of it, in percent (the DEXs tab and the DEX page). */
export const HIP3_CAP_HALF_PCT = 50;
/** Markets the DEX page lists as nearest their own cap, and as the widest oracle gaps: eight each, as the mockup draws them. */
export const HIP3_DEX_PAGE_TOP = 8;
/** A deployer must keep this much HYPE staked to deploy (the builder rule of `MECANISME.md` D1); returned so the front draws the line from the answer. */
export const HIP3_STAKE_REQUIRED_HYPE = 500_000;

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
 * After a pass that left a call unread (a failure, the weight gate or the time limit of a pass), the next look is this
 * long after the LAST entry that pass read (ms, not after its start: a pass lasts about 19 minutes), and reads only the
 * entries the cycle has not read yet: a transient failure heals in ten minutes instead of an hour, and an entry that
 * always fails costs one call (20 weight) every ten minutes, not a whole pass. A retry belongs to the cycle of the pass
 * it completes (the copy keeps that pass's start as its `readAt`), and a cycle that is still incomplete an hour after
 * its start is closed: the next pass reads every entry again.
 */
export const HIP3_REGISTRY_RETRY_MS = 10 * MINUTE_MS;
/**
 * Between two calls of a pass (ms). Why a minute: Hyperliquid's weight is one budget of 1,200 a minute shared by every
 * loop and every visitor-driven read of this process (DATA_BUDGET BU-HL-26). The worst minute of the section's loops
 * together, with the Liquidity tab's books, the deploy auction read retried 3 times and the other consumers over the
 * 800 gate in the same minute, is about 1,108 + 60 = 1,168 without the registry; a registry call 20 s apart could add 60
 * (three calls in the busiest minute) and cross 1,200 (1,228), one call a minute adds 20 (1,188). The data is hourly
 * and no screen waits for it, so a pass of 19 calls takes about 19 minutes and is still hourly.
 */
export const HIP3_REGISTRY_CALL_SPACING_MS = 60_000;
/**
 * A pass stops reading after this long (ms): it never reaches the next hourly one and the copy is written at least
 * once an hour. What it did not reach is read by the retry (about 46 calls fit, the pass is 19 today).
 */
export const HIP3_REGISTRY_PASS_MAX_MS = 45 * MINUTE_MS;
/** A pass that sees this many calls fail in a row stops: Hyperliquid is not answering, and a failed call still spends weight. */
export const HIP3_REGISTRY_MAX_CONSECUTIVE_FAILURES = 2;
/** An entry read more than three cadences ago is `stale` (each entry has its own read time). */
export const HIP3_REGISTRY_STALE_AFTER_MS = 3 * HIP3_REGISTRY_EVERY_MS;
/** The copy outlives a long outage of Hyperliquid by six hours (s): past it the block says there is no copy. */
export const HIP3_REGISTRY_REDIS_TTL_S = 6 * 3_600;
/** The copies the reference reader serves (registry, caps, limits) are read again from Redis at most this often per process (ms). */
export const HIP3_REFERENCE_READ_MEMO_MS = 30_000;

/*
 * The history of the section and of each DEX: one view of the scheduler per range, read from our own hourly table
 * (`perp_market_hourly`), computed only while someone looks at it.
 */

/** The ranges a history request may name, and how many complete UTC days before today each one reaches (`all` is bounded by the table, below). */
export const HIP3_HISTORY_RANGES = { '7d': 7, '30d': 30, '90d': 90, all: 0 } as const;
export type Hip3HistoryRangeKey = keyof typeof HIP3_HISTORY_RANGES;
/** The range the Overview's `history` block and the sparklines of `byDex` are made from. */
export const HIP3_HISTORY_OVERVIEW_RANGE: Hip3HistoryRangeKey = '30d';
/**
 * `all` is every day the table holds, at most this many complete days before today: the table keeps 400 days
 * (`MARKET_HOURLY_KEEP_DAYS`), so the day-end row of an older day has been deleted by the retention job already.
 */
export const HIP3_HISTORY_ALL_MAX_DAYS = 400;
/** The scheduler's key of a range's view. `v1` is bumped when the shape of what the view holds changes. */
export const hip3HistoryViewKey = (range: Hip3HistoryRangeKey): string => `hip3:history:v1:${range}`;

/**
 * The row that stands for a UTC day is the one labelled with its last hour (23:00), which holds the last good sample
 * of that hour, read at about 23:55: a rolling 24 h volume that ends five minutes before midnight, and the open
 * interest of that moment. The Overview's fees of a day are taken at the same moment (`perps.history.ts`).
 */
export const HIP3_HISTORY_DAY_END_HOUR = 23;
/** Seconds between two computations of a view while the Overview, the DEXs tab or a DEX page is open (the table moves every 5 minutes). */
export const HIP3_HISTORY_ACTIVE_S = 300;
/** A view older than this many of its periods is `stale` (a database that did not answer since). */
export const HIP3_HISTORY_STALE_AFTER_PERIODS = 2;
/** The statement ends after this long (ms): it takes 70 ms for the longest range on a table of the full size, so a slow plan is a fault to cut, not a load to wait for. */
export const HIP3_HISTORY_TIMEOUT_MS = 8_000;
/** The last 7 complete days are compared with the 7 before them: all 14 must have a figure. */
export const HIP3_HISTORY_TREND_DAYS = 7;

/*
 * The top traders of one DEX: one view of the scheduler per DEX of the registry, read from the data indexer's
 * `/hip3/leaderboard?dex_id=` (a paid read, 3 credits measured 2026-12-08), computed only while someone looks at it.
 */

/** The scheduler's key of a DEX's ranking. `dex` is the registry's code, lower-cased, so the spelling a request used never makes a second key. `v1` is bumped when the shape of what the view holds changes. */
export const hip3TradersViewKey = (dex: string): string => `hip3:traders:v1:${dex.toLowerCase()}`;
/** Rows asked of the provider (its `limit`) and shown: the page's panel lists ten. 10 rows cost 3 credits (2 + ceil(10 / 10)). */
export const HIP3_TRADERS_ROWS = 10;
/** Seconds between two reads of a DEX with a live market while its page is open: the provider recomputes the ranking about every 5 minutes, and the panel's figures are totals that move slowly. */
export const HIP3_TRADERS_ACTIVE_S = 3_600;
/** Seconds between two reads of a halted DEX while its page is open: a DEX with no live market adds no trade. */
export const HIP3_TRADERS_HALTED_S = 21_600;
/** A copy is `stale` after this many of its periods, never later than the scheduler keeps a value on demand (6 hours): past that the copy is gone and the route says it is warming. */
export const HIP3_TRADERS_STALE_AFTER_PERIODS = 2;
export const HIP3_TRADERS_KEPT_MAX_S = 6 * 3_600;
/**
 * After a failed read of a DEX the provider is not asked for that DEX again for this long (ms). The scheduler's own
 * retry starts at 15 s and doubles, so a provider that is down would otherwise be asked about 12 times in the first
 * hour for each DEX watched, each ask being up to three HTTP attempts of the shared client. Whether a failed call is
 * billed has not been observed.
 */
export const HIP3_TRADERS_FAILURE_PAUSE_MS = 10 * 60_000;

/* ---- HIP-3 against all perps: `GET /hip3/share` ---- */

/** The one window of the answer: this many complete UTC days before today. A request names nothing, so one read and one copy exist. */
export const HIP3_SHARE_DAYS = 90;
/** The categories stack covers the last five weeks: the last 7 days, and the same weekdays four weeks before them. */
export const HIP3_SHARE_MIX_DAYS = 35;
/** The copy is read again after this (s): a day closes once a day, and the read reaches about 45,000 rows. */
export const HIP3_SHARE_TTL_S = 900;
/** The copy is kept this long in Redis, so a busy moment or a failed read can still serve the last one (s). */
export const HIP3_SHARE_KEEP_S = 6 * 3_600;
/** The copy is `stale` once older than two TTL (ms). */
export const HIP3_SHARE_STALE_AFTER_MS = 2 * HIP3_SHARE_TTL_S * 1000;
/** One read at a time in this process (the pool is shared with the pages' other reads), and it ends after this long (ms). */
export const HIP3_SHARE_CONCURRENCY = 1;
export const HIP3_SHARE_TIMEOUT_MS = 8_000;
/** The most markets one read returns (about 450 are listed today). More is an error, never a silent cut: a cut would be a share of part of the market. */
export const HIP3_SHARE_MAX_MARKETS = 2_000;
/**
 * The coverage rule of a day (`hip3.share.ts`). A market is expected on a day when it had the figure on one of the
 * `HIP3_SHARE_COVERAGE_DAYS` sampled days before. It is taken to have stopped trading, not to be missing, once it has
 * been absent for that many sampled days in a row. A day is null when the expected markets it misses held more than
 * `HIP3_SHARE_MAX_MISSING` of the figure of their side (native or HIP-3): at that bound the share moves by at most
 * half a point (f x s x (1 - s), with f = 0.02 and s at most 1).
 */
export const HIP3_SHARE_COVERAGE_DAYS = 7;
export const HIP3_SHARE_MAX_MISSING = 0.02;
/** The one copy; the second name is used while there is no category copy, so the categories appear as soon as there is one. */
export const hip3ShareKey = (withCategories: boolean): string => `hip3:share:v1${withCategories ? '' : ':nocat'}`;
