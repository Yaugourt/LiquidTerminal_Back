/**
 * Parameters of the Portfolio margin section: the rules Hyperliquid's documentation gives (caps, rate curve,
 * liquidation line), how old each copy may be, and the sizes of the lists. A rule of the documentation is written
 * here with the page and the day it was read: the documentation is not dated and has no API, so this file is the only
 * place a change can be dated (a new value is a new commit with a new `PM_DOCS_READ_AT`).
 */
import { RETIRED_STABLECOIN_INDEX } from './retired-stablecoin';

const MINUTE_MS = 60_000;

/** The page of Hyperliquid's documentation the rules below come from. */
export const PM_DOCS_PAGE = 'https://hyperliquid.gitbook.io/hyperliquid-docs/trading/portfolio-margin';
/** The day the rules below were read on that page (UTC midnight). */
export const PM_DOCS_READ_AT = Date.UTC(2026, 11, 18);

/** A cap of a reserve, in units of its token: over every account (`global`) and for one account (`user`). */
export interface PmCapPair {
  global: number;
  user: number;
}

/**
 * The caps of the documentation, by token index of the reserve. `docName` is the name the documentation writes: it
 * says USDT and BTC where the reserves are the spot tokens USDT0 (268) and UBTC (197). HYPE and BTC have no borrow
 * cap in the documentation (they are collateral, nobody borrows them).
 */
export const PM_CAPS: ReadonlyArray<{ token: number; docName: string; supply: PmCapPair; borrow: PmCapPair | null }> = [
  { token: 0, docName: 'USDC', supply: { global: 1_000_000_000, user: 250_000_000 }, borrow: { global: 500_000_000, user: 50_000_000 } },
  { token: 268, docName: 'USDT', supply: { global: 50_000_000, user: 5_000_000 }, borrow: { global: 10_000_000, user: 1_000_000 } },
  { token: 150, docName: 'HYPE', supply: { global: 25_000_000, user: 1_000_000 }, borrow: null },
  { token: 197, docName: 'BTC', supply: { global: 5_000, user: 200 }, borrow: null },
];

/** The stablecoin borrow rate of the documentation: `0.05 + 4.75 * max(0, utilization - 0.8)` per year. */
export const PM_RATE_CURVE = { base: 0.05, slope: 4.75, kink: 0.8 } as const;

/** The documentation: an account becomes liquidatable when its portfolio margin ratio is above this. */
export const PM_LIQUIDATABLE_ABOVE = 0.95;
/** The documentation: `min_borrow_offset`, the dollars added to the maintenance requirement of an account. */
export const PM_MIN_BORROW_OFFSET_USD = 20;

/** The collateral token whose price fall the stress block follows: most of the collateral posted is this one. */
export const PM_STRESS_TOKEN = 'HYPE';
/** The stress block follows a fall of up to this share of the price, by steps of `PM_STRESS_STEP`. */
export const PM_STRESS_MAX_FALL = 0.5;
export const PM_STRESS_STEP = 0.001;

/**
 * Spot tokens left out of every figure of the section, by index: Hyperliquid still lists the reserve of the retired
 * stablecoin, the section never names it, counts it or sums it.
 */
export const PM_RETIRED_TOKENS: ReadonlySet<number> = new Set([RETIRED_STABLECOIN_INDEX]);

/** The perpetual market of a collateral token when its name differs from the token's (the spot token UBTC is BTC on the perps). */
export const PM_PERP_OF_TOKEN: Readonly<Record<string, string>> = { UBTC: 'BTC' };

/** The reserves are read on demand with a 30 s cache: a read older than this is stale (Hyperliquid or the relay is down). */
export const PM_RESERVES_STALE_AFTER_MS = 3 * MINUTE_MS;
/** Accounts without debt are read again every 30 minutes, so the oldest account of the copy is stale past three of those. */
export const PM_ACCOUNTS_STALE_AFTER_MS = 90 * MINUTE_MS;
/** The margin ratios are read every 15 minutes (when the switch is on): stale past three of those. */
export const PM_RATIOS_STALE_AFTER_MS = 45 * MINUTE_MS;
/**
 * How long a read of the reserve history is kept, in seconds, by the length of its samples. The 4 hour samples were read
 * every 5 minutes, 48 times for each new one.
 */
export const PM_HISTORY_CACHE_S = { '1h': 300, '4h': 1_800, '1d': 1_800 } as const;
/** The last read of the history is kept this long, to be served with its date when a new one fails. */
export const PM_HISTORY_COPY_KEEP_S = 6 * 3_600;
/** The history of the page is the 4 hour one, kept 30 minutes: stale past three of those. */
export const PM_HISTORY_STALE_AFTER_MS = 90 * MINUTE_MS;

/** The margin ratio is read for this many of the largest borrowers, every `PM_RATIO_EVERY_MS` (`PM_RATIO_ENABLED=true`). */
export const PM_RATIO_TOP = 100;
export const PM_RATIO_EVERY_MS = 15 * MINUTE_MS;

/** Rows of a view of the accounts in the overview, and per page of `GET /portfolio-margin/accounts`. */
export const PM_ACCOUNTS_PAGE_SIZE = 20;
/** The concentration figure: the share of the debt found held by this many accounts. */
export const PM_TOP_SHARE_OF = 10;

/** The overview is built again at most this often for the same inputs. */
export const PM_OVERVIEW_MEMO_MS = 10_000;
