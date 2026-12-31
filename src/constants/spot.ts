/**
 * Parameters of the Spot section: what a spot token and a pair are, the rules of the figures, the copies its loops keep
 * and their cadences. A route only reads copies; the loops are the only code here that starts a read.
 */
import { nonNegativeIntEnv } from '../utils/env';
import { RETIRED_STABLECOIN_INDEX } from './retired-stablecoin';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const SPOT_DAY_MS = 24 * HOUR_MS;

/** The token the site no longer lists: it is left out where the list is read, with every pair that has it as base or quote. */
export const SPOT_REMOVED_TOKEN_INDEX = RETIRED_STABLECOIN_INDEX;
/** The time of its sale in the list of past sales, which carries no token id: it is matched by this, never by name. */
export const SPOT_REMOVED_SALE_TIME = 1_757_923_209_065;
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
/**
 * The bridged figures (volume, share, count) are shown once the details of each of this many most traded base tokens
 * (24 h volume) have been tried: before that, a bridged asset among them may be counted as none.
 */
export const SPOT_BRIDGED_TRIED_TOKENS = 20;

/* The holder checks behind the market cap and the holder facts (`spot.holder-checks.service.ts`). */
/** A token's list is read from this much volume in 24 hours. */
export const SPOT_HOLDER_LIST_MIN_VOLUME_USD = 10_000;
/** The lists read at most, the most traded tokens first: a bound on the downloads. */
export const SPOT_HOLDER_LISTS_MAX = 40;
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
/** The past sales of deploy slots, as the Hypurrscan client keeps them. */
export const SPOT_SALES_KEY = 'hypurrscan:auctions';
export const SPOT_AUCTION_FLOOR_HYPE = 500;
/** Deploy gas was paid in USDC before this instant, in HYPE from it. */
export const SPOT_HYPE_GAS_SINCE_MS = 1_748_277_000_047;
export const SPOT_AUCTION_SALES_WINDOW_MS = 30 * SPOT_DAY_MS;
export const SPOT_AUCTION_STALE_AFTER_MS = 5 * MINUTE_MS;

/* The order books of the most traded pairs (`spot.books.service.ts`), shared by every page that shows one. */
export const SPOT_BOOKS_KEY = 'spot:books:v1';
export const SPOT_BOOKS_LOCK = 'poll:spot:books';
export const SPOT_BOOKS_TTL_S = 24 * 60 * 60;
/** The pairs read: those with the most volume in 24 hours. */
export const SPOT_BOOK_PAIRS = 30;
/** Levels a side an `l2Book` answer holds at most: a side with fewer has no more. */
export const SPOT_BOOK_LEVELS = 20;
/** The order whose cost is computed, on each side. */
export const SPOT_BOOK_ORDER_USD = 10_000;
/** The depth counts what rests within this many basis points of the mid. */
export const SPOT_BOOK_BAND_BP = 10;
/** A spread under this many basis points is a tight book. */
export const SPOT_TIGHT_SPREAD_BP = 5;
/** Each pair is read again this often. */
export const SPOT_BOOKS_EVERY_MS = 5 * MINUTE_MS;
/** Between two calls: a pass of 30 pairs is spread over two minutes, 30 weight in each. */
export const SPOT_BOOKS_SPACING_MS = 4_000;
/** How often a pass whose next call waits for its place asks again (`history.minute.ts`). */
export const SPOT_BOOKS_PLACE_LOOK_MS = 1_000;
export const SPOT_BOOKS_TICK_MS = 15_000;
/** A pass ends after this many pairs in a row that neither source answered. */
export const SPOT_BOOKS_MAX_CONSECUTIVE_FAILURES = 5;
/** Books asked of the data provider's relay in one UTC day, at most: 5,000 credits at 3 a book. Past it only Hyperliquid is asked. */
export const SPOT_BOOKS_RELAY_READS_PER_DAY = 1_666;
/** A book older than three periods makes the panel `stale`. */
export const SPOT_BOOKS_STALE_AFTER_MS = 3 * SPOT_BOOKS_EVERY_MS;
/** A book older than this says nothing of the market any more: it is not shown. */
export const SPOT_BOOK_MAX_AGE_MS = HOUR_MS;

/* The answers built from copies (`services/spot/section/spot.answer.ts`). */
/** An answer is not built again within this long, however often the copies change. */
export const SPOT_ANSWER_MEMO_MS = 5_000;
/** With no copy changed, the answer is still looked at again this often: ages and the UTC day move with time. */
export const SPOT_ANSWER_CLOCK_MS = MINUTE_MS;

/* The Markets tab (`GET /spot/markets`). */
/** The pairs shown one by one in the volume by day; the others are summed. */
export const SPOT_MARKETS_SERIES_PAIRS = 8;
/** Lower bounds of the brackets of 24 h pair volume, the largest first. */
export const SPOT_VOLUME_BRACKETS_USD = [10_000_000, 1_000_000, 100_000, 10_000, 0] as const;
/** The "large pairs" of the ribbon. */
export const SPOT_LARGE_PAIR_USD = 1_000_000;
/** The breadth by day counts the pairs with at least this much volume in the day, */
export const SPOT_BREADTH_MIN_VOLUME_USD = 10_000;
/** and takes the share of this many largest pairs of the day. */
export const SPOT_BREADTH_TOP_PAIRS = 5;

/* The Tokens tab (`GET /spot/tokens`). */
/** The deployers shown one by one, those with the most tokens. */
export const SPOT_TOP_DEPLOYERS = 10;

/*
 * The live fills (`spot.fills-feed.service.ts`): the latest trades of each pair and the large trades of the last
 * 24 hours, from the fills socket the back already holds.
 */
/** Trades kept of each pair, the newest. */
export const SPOT_LATEST_TRADES_KEPT = 20;
/** Trades of each pair shown on the page of one token. */
export const SPOT_LATEST_TRADES_SHOWN = 10;
/**
 * The size classes of the large trades, in dollars: those of the perpetual Order flow tab divided by ten. A spot trade
 * of $100,000 is rare: on the reading of 26 December the mean trade of the twelve pairs read ran from $20 to $4,800
 * and the largest of the 80 latest trades was $6,784. The first one is the floor of what is kept.
 */
export const SPOT_LARGE_TRADE_FLOORS_USD = [10_000, 50_000, 100_000] as const;
/** Large trades held at most; the volume of a whole day of the market is about 8,000 trades of the floor. */
export const SPOT_LARGE_TRADES_ROW_CAP = 10_000;
export const SPOT_LARGE_TRADES_KEEP_MS = SPOT_DAY_MS;
/** The pairs and their quote prices are looked at, and what is due is written, this often. */
export const SPOT_FILLS_TICK_MS = 5_000;
/** The copies are written at most this often, as the perpetual large fills are: what a restart loses, with its own length. */
export const SPOT_FILLS_SAVE_EVERY_MS = 5 * MINUTE_MS;
export const SPOT_FILLS_LATEST_KEY = 'spot:fills:latest:v1';
export const SPOT_FILLS_LARGE_KEY = 'spot:fills:large:v1';
export const SPOT_FILLS_COVERAGE_KEY = 'spot:fills:coverage:v1';
/** A quiet pair's latest trades are days old: they are kept this long without a write. */
export const SPOT_FILLS_TTL_S = 7 * 24 * 60 * 60;
export const SPOT_FILLS_LARGE_TTL_S = 25 * 60 * 60;
/** Holes kept at most, and for at most this long; a hole let go moves the start of the coverage past it. */
export const SPOT_FILLS_GAPS_KEPT = 100;
export const SPOT_FILLS_GAPS_KEEP_MS = 7 * SPOT_DAY_MS;
/** The socket down longer than this: the trades are `stale`. */
export const SPOT_FILLS_STALE_AFTER_MS = 5 * MINUTE_MS;

/*
 * The page of one token (`GET /spot/token/:index`) and its candles.
 */
/** Token answers held in memory, the least recently asked leaving first; only tokens that exist. */
export const SPOT_TOKEN_PAGES_KEPT = 64;
/** A pair under this part of its token's volume, or under this volume in 24 hours, is tagged thin. */
export const SPOT_THIN_PAIR_SHARE = 0.01;
export const SPOT_THIN_PAIR_VOLUME_USD = 10_000;
/** The pairs shown of a token that is a quote. */
export const SPOT_QUOTE_OF_ROWS = 8;
/** Holes of the trades given with the list, the latest ones. */
export const SPOT_TOKEN_HOLES_SHOWN = 5;
/** Spot and perpetual are compared only up to this difference between their mids. */
export const SPOT_PERP_MAX_GAP = 0.05;
/** The perpetual of a Unit token is the name without its leading U; where that is not the venue's name, it is here. */
export const SPOT_UNIT_PERP_NAMES: Readonly<Record<string, string>> = { UFART: 'FARTCOIN' };
/** The perp poller writes every few seconds: a copy older than this is `stale`. */
export const SPOT_PERPS_STALE_AFTER_MS = 3 * MINUTE_MS;

/*
 * The candles of the pairs a token page is looking at (`spot.token.candles.ts`): the watched candle service of
 * `services/candles`, one instance per interval. The caps bound what requests can make read; reads of a whole window
 * are capped apart, and the ends of the windows already held go on over that cap.
 */
export const SPOT_CANDLES_SETTINGS = {
  '1h': {
    keyPrefix: 'spot:candles:v1:1h:',
    intervalMs: HOUR_MS,
    windowMs: 14 * SPOT_DAY_MS,
    tailMs: 3 * HOUR_MS,
    refreshMs: 2 * MINUTE_MS,
    watchedMs: 5 * MINUTE_MS,
    keepMs: 6 * HOUR_MS,
    kept: 40,
    concurrent: 2,
    capSpanMs: MINUTE_MS,
    readsPerSpan: 30,
    windowReadsPerSpan: 20,
    tickMs: 1_000,
    staleAfterMs: 10 * MINUTE_MS,
  },
  '1d': {
    keyPrefix: 'spot:candles:v1:1d:',
    intervalMs: SPOT_DAY_MS,
    windowMs: 90 * SPOT_DAY_MS,
    tailMs: 2 * SPOT_DAY_MS,
    refreshMs: 10 * MINUTE_MS,
    watchedMs: 15 * MINUTE_MS,
    keepMs: 24 * HOUR_MS,
    kept: 40,
    concurrent: 2,
    capSpanMs: MINUTE_MS,
    readsPerSpan: 15,
    windowReadsPerSpan: 10,
    tickMs: 1_000,
    staleAfterMs: 30 * MINUTE_MS,
  },
} as const;

/**
 * HypeDexer credits the candles of the token pages (hours and days together) may spend on the relay in one UTC day, at
 * most: past it, Hyperliquid only.
 */
export const SPOT_CANDLES_RELAY_CREDITS_PER_DAY = nonNegativeIntEnv('SPOT_CANDLES_RELAY_CREDITS_PER_DAY', 100_000);
export const SPOT_CANDLES_RELAY_CREDITS_KEY_PREFIX = 'spot:candles:relay-credits:';

/* The Launches tab (`GET /spot/launches`). */
/** The spot deploy state and the time of its last read, as the deploy client keeps them. */
export const SPOT_DEPLOY_STATE_KEY = 'spot:deploy:state';
export const SPOT_DEPLOY_STATE_AT_KEY = 'spot:deploy:state:read_at';
/** When the list of past sales was last read; the list itself is written only when it changes. */
export const SPOT_SALES_AT_KEY = `${SPOT_SALES_KEY}:read_at`;
/** The list is read every 20 seconds: older than this is `stale`. */
export const SPOT_SALES_STALE_AFTER_MS = 10 * MINUTE_MS;
/** The held copy of the deploy actions is refreshed by the explorer's readers, not by this page: older than this is `stale`. */
export const SPOT_DEPLOY_ACTIONS_STALE_AFTER_MS = HOUR_MS;
/*
 * The rule of the deploy auction's slots: one slot every 31 hours, its price falling in a straight line from the start
 * price to the floor, the start price being twice the price of the previous slot when that one sold, else the floor.
 */
export const SPOT_AUCTION_SLOT_MS = 31 * HOUR_MS;
/** A sale whose price is further than this from what the rule gives, as a share of it and in HYPE, is off the rule. */
export const SPOT_RULE_TOLERANCE_SHARE = 0.02;
export const SPOT_RULE_TOLERANCE_HYPE = 1;
/** The slots that ended shown one by one, before the open one. */
export const SPOT_SLOTS_SHOWN = 14;
/** The lower bounds of the price bands above the first one (the floor in HYPE, free in USDC). */
export const SPOT_PAID_BANDS_HYPE = [600, 800, 1_000] as const;
export const SPOT_PAID_BANDS_USDC = [1_000, 10_000, 50_000, 200_000, 500_000] as const;


/*
 * The Order flow tab (`GET /spot/order-flow`).
 */
/** Spot TWAPs that ended in error kept of each pair in the TWAP view, the newest (`spot.twap-tally.ts`). */
export const SPOT_TWAP_ERRORS_PER_PAIR = 50;
/** The longest text of an error reason passed on from the source's status. */
export const SPOT_TWAP_REASON_CHARS = 120;
/** `latest`: the pairs listed, those with the most volume in 24 hours. */
export const SPOT_FLOW_LATEST_PAIRS = 8;
/** `large`: the newest trades each size class lists, and the pairs with the most dollars it lists. */
export const SPOT_FLOW_LARGE_SHOWN = 50;
export const SPOT_FLOW_LARGE_PAIRS = 10;
