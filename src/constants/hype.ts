/*
 * The HYPE section (`GET /hype/*`): its addresses, the cadence of each input, and the bounds of the two jobs that fill the
 * table of the Assistance Fund's days (`hype_fund_day`).
 */
import { PLACE_LOOK_MS } from './hourly-records';
import { RETIRED_STABLECOIN_INDEX } from './retired-stablecoin';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const HYPE_TOKEN_INDEX = 150;
export const HYPE_TOKEN_ID = '0x0d01dc56dcaaca66ad901c959b4011ec';
export const USDC_TOKEN_INDEX = 0;
/** The HYPE/USDC spot pair: the one price of the section. */
export const HYPE_SPOT_COIN = '@107';
/** A quote token that was retired: its HYPE pair is not a live market and is left out of the volume. */
export const HYPE_RETIRED_QUOTE_TOKEN_INDEX = RETIRED_STABLECOIN_INDEX;

export const HYPE_ASSISTANCE_FUND = '0xfefefefefefefefefefefefefefefefefefefefe';
/** The address Hyperliquid lists as non-circulating beside the fund. Not labelled: nothing first-hand names it. */
export const HYPE_NON_CIRCULATING_ADDRESS = '0x43e9abea1910387c4292bca4b94de81462f8a251';
export const HYPE_ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const HYPE_DEAD_ADDRESS = '0x000000000000000000000000000000000000dead';
/** Holds on HyperCore the HYPE that is on HyperEVM (documented by Hyperliquid). */
export const HYPE_SYSTEM_ADDRESS = '0x2222222222222222222222222222222222222222';
export const HYPE_GENESIS_LARGE = 1_000_000;
/** Listed in the launch distribution with 428,062,211 HYPE; it holds none today, and Hyperliquid's emissions reserve is a counter, not a balance. */
export const HYPE_LAUNCH_RESERVE_ADDRESS = '0xdddddddddddddddddddddddddddddddddddddddd';
/** The two launch balances that are not a wallet's: left out of the check of the launch wallets, and named. */
export const HYPE_LAUNCH_LEFT_OUT: readonly string[] = [HYPE_LAUNCH_RESERVE_ADDRESS, HYPE_NON_CIRCULATING_ADDRESS];
/** Launch wallets by what they received, the largest first: the smallest balance of each class. */
export const HYPE_LAUNCH_CLASSES = [1_000_000, 100_000, 10_000, 1_000, 100, 0] as const;
/** The addresses taken out of the second concentration curve: HYPE that is on HyperEVM, the fund's, and the one that does not circulate. */
export const HYPE_OWN_ADDRESSES: readonly string[] = [HYPE_NON_CIRCULATING_ADDRESS, HYPE_SYSTEM_ADDRESS, HYPE_ASSISTANCE_FUND];
/** Where the concentration curve is read: the largest 1, 2, 3... addresses. The holders service keeps the largest 10,000. */
export const HYPE_CURVE_RANKS = [1, 2, 3, 5, 10, 20, 30, 50, 100, 200, 300, 500, 1_000, 2_000, 3_000, 5_000, 10_000] as const;

export const HYPE_CANDLE_COINS = { hype: HYPE_SPOT_COIN, btc: 'BTC', eth: 'ETH', sol: 'SOL' } as const;
/** The first daily candle of HYPE/USDC: 29 Nov 2024. */
export const HYPE_CANDLES_FROM_MS = Date.UTC(2024, 10, 29);

/** The first sale of a spot auction paid in HYPE; the ones before were paid in USDC (same instant as the auctions page). */
export const HYPE_SPOT_AUCTION_SPLIT_MS = 1_748_277_000_047;
/** Rows asked of the HIP-3 auction history: an answer this long may have lost the oldest ones. */
export const HYPE_HIP3_AUCTION_ROWS = 500;

/** Every input is one copy in Redis with its own read time. */
export const HYPE_INPUTS = ['spot', 'token', 'fund', 'system', 'validators', 'delegations', 'candles', 'ledger', 'income', 'holders', 'fundDays', 'fundToday', 'launch'] as const;
export type HypeInput = (typeof HYPE_INPUTS)[number];

/** A copy older than this is renewed by the next request that needs it, in the background. Nobody looking: no read. */
export const HYPE_CADENCE_MS: Record<HypeInput, number> = {
  spot: MINUTE_MS,
  token: HOUR_MS,
  fund: 5 * MINUTE_MS,
  system: 15 * MINUTE_MS,
  validators: 15 * MINUTE_MS,
  delegations: HOUR_MS,
  candles: HOUR_MS,
  ledger: 10 * MINUTE_MS,
  income: 30 * MINUTE_MS,
  holders: 10 * MINUTE_MS,
  fundDays: 5 * MINUTE_MS,
  fundToday: MINUTE_MS,
  launch: DAY_MS,
};
/** Inputs a job of their own keeps: a request takes the copy as it is, and never starts a read of them. */
export const HYPE_KEPT_BY_A_JOB: ReadonlySet<HypeInput> = new Set<HypeInput>(['launch']);
/** A copy is stale past this many cadences. */
export const HYPE_STALE_CADENCES = 3;
/**
 * Inputs whose read time is that of an upstream list renewed on its own clock: the limit covers that clock too. The holder
 * lists are regenerated about every 10 minutes and our own view of them is up to 10 minutes old.
 */
export const HYPE_STALE_AFTER_MS: Partial<Record<HypeInput, number>> = { holders: HOUR_MS };
/** The fee counter ticks once a day: the same limit as the revenue route's. The other origins are lists read every 30 minutes at most. */
export const HYPE_INCOME_STALE_AFTER_MS = { perpSpot: 30 * HOUR_MS, other: 3 * HOUR_MS } as const;

/** The last reading outlives its cadence by far, so a source that is down still leaves its last figures, dated. */
export const HYPE_COPY_TTL_S = 60 * 86_400;
export const hypeCopyKey = (input: HypeInput): string => `hype:section:${input}:v1`;
/** How long a request waits for an input that has no copy at all. */
export const HYPE_FIRST_READ_WAIT_MS = 8_000;
/** After a failed read, the next try waits this long. */
export const HYPE_RETRY_AFTER_MS = 30_000;
/** How long one serialized answer is reused. */
export const HYPE_MEMO_MS = 10_000;

/* The launch wallets, checked once a day (`hype.launch.service.ts`) */

/**
 * A look every 5 seconds, which asks nothing of anybody until the copy is a day old. Then it waits for the place shared with the
 * history (`history.minute.ts`), open for a few seconds at a time on a busy backend: a look every 10 minutes never met it.
 */
export const HYPE_LAUNCH_LOOK_MS = PLACE_LOOK_MS;
/** After a check that failed, or that gave lists already a day old, the next one waits this long. */
export const HYPE_LAUNCH_RETRY_MS = HOUR_MS;
export const HYPE_LAUNCH_LOCK = 'poll:hype:launch-wallets';
/** The two holder lists are 19 MB, behind the other downloads of the explorer. */
export const HYPE_LAUNCH_LOCK_TTL_S = 180;
export const HYPE_LAUNCH_QUEUE_WAIT_MS = 60_000;

/* The table of the fund's days */

/** Days whose hours and sizes are read for the pace and the executions: the longest window. */
export const FUND_DETAIL_DAYS = 30;
export const FUND_FILLS_PAGE_ROWS = 2_000;
/** Pages of one day, at most (60,000 fills; the busiest day seen had 6,464). */
export const FUND_FILLS_MAX_PAGES = 30;
export const FUND_LATEST_FILLS = 12;
/** Days of the fund's share of the HYPE/USDC volume, at most. */
export const FUND_SHARE_DAYS = 90;

/** The daily job: a look every 5 minutes that reads at most ONE day, and nothing at all once every reachable day is stored. */
export const FUND_DAYS_TICK_MS = 5 * MINUTE_MS;
/** Days the job looks back: past the reach of the free API (17 to 19 days seen), so no reachable day is forgotten. */
export const FUND_DAYS_LOOKBACK = 25;
/** A day is read once it has been over this long. */
export const FUND_DAYS_SETTLE_MS = 2 * MINUTE_MS;
/** What a quarter of a day weighs: 20, and 1 per 20 fills (500 at most in the 8 days read on 2026-12-31, so 45). */
export const FUND_DAYS_READ_WEIGHT = { most: 45, least: 20 };
/**
 * A read of the job waits for its place among the catch-up reads: looked at this often, for this long at most. Longer than it takes to
 * have a share (`CATCH_UP_LATE_MS`, then every `CATCH_UP_SHARE_EVERY_MS`): a day whose first quarter is read is read to its end.
 */
export const FUND_DAYS_ROOM_LOOK_MS = 5_000;
export const FUND_DAYS_ROOM_WAIT_MS = 20 * MINUTE_MS;
export const FUND_DAYS_LOCK = 'lock:hype:fund-days';
export const FUND_DAYS_LOCK_TTL_S = 120;

/** The one-time history fill (OFF unless `HYPE_BUYBACKS_HISTORY_ENABLED=true`): a step a minute, one day a step. */
export const FUND_HISTORY_TICK_MS = MINUTE_MS;
export const FUND_HISTORY_LOCK = 'lock:hype:fund-history';
/** The first day it reads by default. HypeDexer holds fills of the fund since 2024-12-03; `HYPE_BUYBACKS_HISTORY_FROM` moves the start. */
export const FUND_HISTORY_DEFAULT_FROM = '2025-03-22';
export const FUND_HISTORY_PAGE_ROWS = 1_000;
export const FUND_HISTORY_MAX_PAGES = 60;
/** Credits the whole fill may spend, estimated at 2 a call plus 1 per 10 rows; `HYPE_BUYBACKS_HISTORY_MAX_CREDITS` changes it. */
export const FUND_HISTORY_DEFAULT_MAX_CREDITS = 55_000;
/** Failures in a row after which the fill stops until the process restarts. */
export const FUND_HISTORY_MAX_FAILURES = 5;
export const fundHistoryCredits = (rows: number): number => 2 + Math.ceil(rows / 10);
