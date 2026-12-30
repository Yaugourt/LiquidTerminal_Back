/*
 * The Stablecoins section (`GET /stablecoins/*`): the stablecoins it knows, the cadence of each read, its bounds, and the
 * thresholds the pages use.
 */
import { RETIRED_STABLECOIN_INDEX } from './retired-stablecoin';

const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/* The stablecoins */

export const COUNTED_SYMBOLS = ['USDC', 'USDT0', 'USDE'] as const;
export type CountedSymbol = (typeof COUNTED_SYMBOLS)[number];
/** The two whose supply on HyperCore can be read; USDC is counted by its reserve. */
export const SUPPLY_SYMBOLS = ['USDT0', 'USDE'] as const;
export type SupplySymbol = (typeof SUPPLY_SYMBOLS)[number];

export interface KnownStablecoin {
  symbol: string;
  /** Spot token index: Hyperliquid marks no token as a stablecoin, so this list is ours, checked against `spotMeta` at each answer. */
  index: number;
  tokenId: string;
  /** Not counted, but its pair against USDC is a dollar price: its book is given among the thin markets. */
  thinMarket?: true;
  /** Linked to HyperEVM: `tokenDetails` gives its declared maximum. It answers 500 for most of those that are not linked. */
  readMaximum?: true;
}
export const STABLECOINS: readonly KnownStablecoin[] = [
  { symbol: 'USDC', index: 0, tokenId: '0x6d1e7cde53ba9467b783cb7c530ce054' },
  { symbol: 'USDT0', index: 268, tokenId: '0x25faedc3f054130dbb4e4203aca63567' },
  { symbol: 'USDE', index: 235, tokenId: '0x2e6d84f2d7ca82e6581e03523e4389f7' },
  { symbol: 'FEUSD', index: 241, tokenId: '0x88102bea0bbad5f301f6e9e4dacdf979', thinMarket: true, readMaximum: true },
  { symbol: 'USDXL', index: 239, tokenId: '0xf448c3cad413cdf0feb1746d7b057967', thinMarket: true, readMaximum: true },
  { symbol: 'USDHL', index: 291, tokenId: '0xd289c79872a9eace15cc4cadb030661f', thinMarket: true, readMaximum: true },
  { symbol: 'USR', index: 248, tokenId: '0x44759ebad788666b5ab35f4e20cea722', readMaximum: true },
  { symbol: 'USDUC', index: 384, tokenId: '0xc263817e2b4140ee3f6d94e036bcf4a7', readMaximum: true },
  { symbol: 'HUSD', index: 229, tokenId: '0x2d8e9750853bde71a1262a73c0025f99' },
  { symbol: 'USDY', index: 303, tokenId: '0x36ce8f49a71509ec6d2c1c946ed5b845' },
  { symbol: 'DUSD', index: 309, tokenId: '0x38714be3e734fb386dc1ba1d095d7916' },
  { symbol: 'HUSDE', index: 329, tokenId: '0x576a5a12ff24d3b6bdec80737707f493' },
  { symbol: 'USDG', index: 352, tokenId: '0xae87b5246dd9f377b14bbadcf3c72131' },
  { symbol: 'WUSDN', index: 375, tokenId: '0xc62a55d6081b5879fcdf2ace9160c0ba' },
  { symbol: 'USDN', index: 377, tokenId: '0x92ec40275450da1c84f0f50887c40233' },
  { symbol: 'RLUSD', index: 392, tokenId: '0xcf79c40d98396e61c2d01c0984847f72' },
  { symbol: 'USDV', index: 448, tokenId: '0x0f80d44fa12c1a50fa074aed46cc58fd' },
];
/** Tokens still in `spotMeta` that the section leaves out of every list, pair count and total (a stablecoin that was retired). */
export const LEFT_OUT_TOKENS: ReadonlySet<number> = new Set([RETIRED_STABLECOIN_INDEX]);

/* Addresses, all checked on chain on 2026-12-22 */

export const USDC_CONTRACT = '0xb88339cb7199b77e23db6e890353e22632ba630f';
/** The reserve of the USDC of HyperCore: these two accounts' USDC on HyperEVM. */
export const TREASURY = '0xc20699185c15d0a2fd65779bb5d69f5b0b113c00';
/** The contract `spotMeta` links USDC to. ONE name on every page: "Linked contract". */
export const LINKED_CONTRACT = '0x6b9e773128f453f5c2c60935ee2de2cbc5390a24';
export const USDC_DECIMALS = 6;
/** `parked`: genesis holders whose balance never circulated; with the system address, they are taken off the maximum supply. */
export const SUPPLY_TOKENS: Record<SupplySymbol, { contract: string; decimals: number; parked: readonly string[] }> = {
  USDT0: { contract: '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb', decimals: 6, parked: [] },
  USDE: { contract: '0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34', decimals: 18, parked: ['0x59aca060ff4911d73dcf5dbd1ebbf3950424054f'] },
};
/** A maximum supply of 2^64 - 1 units (8 decimals) is the largest number the field holds, not a limit. */
export const PLACEHOLDER_MAX_SUPPLY = 184_467_440_737;
/** The two readings of one supply (HyperCore, HyperEVM) match up to this many units: transfers under way. */
export const PROOF_TOLERANCE_UNITS = 10;

/* Cadences */

/** A copy older than its cadence is renewed by the request that needs it; past its limit its block is `stale`. */
export interface Cadence {
  everyMs: number;
  staleMs: number;
  /** Due when a new period of this length has started since the read (plus `settleMs`), not after an age. */
  alignMs?: number;
}
const every = (minutes: number, staleMinutes = minutes * 3): Cadence => ({ everyMs: minutes * MINUTE_MS, staleMs: staleMinutes * MINUTE_MS });
/** How long after an hour or a day is over its last rows are taken as final. */
export const SETTLE_MS = 30_000;
/** Copies other pollers keep: never renewed by a request of this section. */
export const SPOT_CADENCE = every(1, 5);
export const HIP3_CADENCE = every(1, 5);
/** The spot balance series gets a new running point about every 20 minutes (14:01 then 14:21 on 2026-12-22). */
export const SERIES_CADENCE = every(20, 120);
export const DETAILS_CADENCE = every(60, 24 * 60);
export const HOLDERS_CADENCE = every(10, 24 * 60);
export const SUPPLY_CADENCE = every(1, 5);
export const BOOKS_CADENCE = every(1, 5);
export const HOURS_CADENCE: Cadence = { everyMs: HOUR_MS, staleMs: 3 * HOUR_MS, alignMs: HOUR_MS };
export const DAYS_CADENCE: Cadence = { everyMs: DAY_MS, staleMs: 2 * DAY_MS, alignMs: DAY_MS };
export const FLOWS_CADENCE: Cadence = { everyMs: HOUR_MS, staleMs: 3 * HOUR_MS, alignMs: HOUR_MS };
export const YIELD_CADENCE = every(5);
export const OTHER_YIELD_CADENCE = every(60);
export const MINTS_CADENCE = every(5);
export const RESERVE_DAYS_CADENCE = every(10, 60);
/** `GET /stablecoins/flows/history`: the table `stable_flow_hourly` gets a row an hour; a failed read keeps the last one. */
export const FLOWS_HISTORY_CADENCE = every(5, 60);
export const FLOWS_HISTORY_RETRY_MS = MINUTE_MS;
/** UTC days it gives, the running one included, and whole hours it gives one by one. */
export const FLOWS_HISTORY_DAYS = 90;
export const FLOWS_HISTORY_HOURS = 168;
/** The declared maximum of a stablecoin that is not counted enters no figure: once a day is enough. */
export const OTHER_DETAILS_MS = DAY_MS;

export const COPY_TTL_S = 7 * 86_400;
export const STABLE_COPIES = ['supply', 'details', 'books', 'hours', 'days', 'flows', 'ledger', 'otherLedgers', 'mints'] as const;
export type StableCopy = (typeof STABLE_COPIES)[number];
/** A change of what a copy holds starts on a fresh key. `flows` v2: the sends to the system address are kept too. */
const COPY_VERSION: Partial<Record<StableCopy, number>> = { flows: 2 };
export const copyKey = (name: StableCopy): string => `stable:section:${name}:v${COPY_VERSION[name] ?? 1}`;

/** How long a request waits for an input that has no copy, or one past its limit. */
export const FIRST_READ_WAIT_MS = 8_000;
/** After a failed read, the next try waits this long; after one refused for want of budget, less. */
export const RETRY_AFTER_MS = 30_000;
export const RETRY_REFUSED_MS = 10_000;
/** How long one serialized answer is reused. */
export const PAGE_MEMO_MS = 10_000;

/* HyperEVM */

/** Calls a minute the section may send to the public HyperEVM node, the whole process together (the node allows about 100 per IP). */
export const EVM_CALLS_PER_MINUTE = 10;
/** Blocks of the window of mints and burns: the public node answers 1,000 at most. About 15 minutes. */
export const MINT_WINDOW_BLOCKS = 900;
export const MINT_ROWS_SHOWN = 4;

/* Spot balances */

/** "Outside spot" sets the reserve against the spot balances only when the two were read this close to each other. */
export const SAME_MOMENT_MS = 10 * MINUTE_MS;
/** The reserve readings kept to find one of the moment of the spot balances. */
export const RESERVE_TRAIL_STEP_MS = 5 * MINUTE_MS;
export const RESERVE_TRAIL_KEEP = 48;

/* Peg */

/** Hyperliquid documentation, "Permissionless spot quote assets": 100K USDC each side within 0.2 %, 1M within 1 %. */
export const DEPTH_BANDS = { within20bp: { bp: 20, requiredUsd: 100_000 }, within100bp: { bp: 100, requiredUsd: 1_000_000 } } as const;
/** A book whose bid and ask are this far apart has no mid worth writing. */
export const WIDE_SPREAD_BP = 100;
/** The public book gives this many levels a side: a side that has them all may go on further. */
export const BOOK_LEVELS = 20;
export const ORDER_SIZES = [10_000, 100_000, 1_000_000] as const;
/** An hour (or a day) counts from this many trades and dollars: the documentation's own rule for a candle. */
export const COUNTED_TRADES = 3;
export const COUNTED_USD = 1_000;
export const HOURS_KEPT = 90 * 24;

/* Flows */

/** Hyperliquid answers 2,000 rows at most, oldest first; a day is about 9 pages. */
export const LEDGER_PAGE_ROWS = 2_000;
/** A page may weigh up to 120 (20, plus 1 per 20 rows if Hyperliquid counts them): two a read, and the next read 30 s later. */
export const FLOWS_PAGES_A_READ = 2;
/** Under the 30 s the page asks again after: counted from the END of a read, an equal wait would refuse every other request. */
export const UNFINISHED_RETRY_MS = 25_000;
export const FLOWS_HOURS = 24;
export const LARGE_CREDIT_USD = 100_000;
export const VERY_LARGE_CREDIT_USD = 1_000_000;
export const LARGE_CREDITS_MAX = 300;

/* Holders */

export const TOP_HOLDERS_SHOWN = 10;

/* The reserve, day by day */

export const RESERVE_DAY_TICK_MS = MINUTE_MS;
/** The balance of a day is the first one read in this first part of the UTC day; later, the day stays without a row. */
export const RESERVE_DAY_WINDOW_MS = HOUR_MS;
export const RESERVE_DAY_LOCK = 'lock:stable:reserve-day';
export const RESERVE_DAY_LOCK_TTL_S = 60;
/** An implied rate needs this many of the 30 days of its interval. */
export const RATE_MIN_DAYS = 28;
/** A block older than this is not "now": the node is behind. */
export const EVM_BLOCK_MAX_AGE_MS = 5 * MINUTE_MS;
