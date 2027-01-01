import type { HistoryFillKind } from '../contracts/perps/history-fill';
import { enabledUnlessFalseEnv, positiveIntEnv } from '../utils/env';

/**
 * Parameters of the two one-off fills of the hourly table `perp_market_hourly` that run when the server starts:
 * the paid funding rates (Hyperliquid's `fundingHistory`) and the open interest (HypeDexer's `openInterestHistory`),
 * each for the past days of every market. They fill what is missing and then stop; a restart works out again what
 * is still missing from the table itself.
 */

const MINUTE_MS = 60_000;

/** Where a fill keeps how far it is, for the handlers of the pages (never an upstream call). */
export const historyFillStatusKey = (kind: HistoryFillKind): string => `perps:history-fill:${kind}:v1`;
/** The status of a fill that is running is kept this long after its last write: the writer renews it every minute, so a dead one disappears. */
export const HISTORY_FILL_RUNNING_TTL_S = 10 * 60;
/** The status of a fill that ended (done or failed) is kept this long. */
export const HISTORY_FILL_ENDED_TTL_S = 30 * 24 * 3_600;
/** The pages read the status copy at most this often per process. */
export const HISTORY_FILL_READ_MEMO_MS = 5_000;
/** A running fill stores its status again this often, so a dead process leaves nothing that claims to be running. */
export const HISTORY_FILL_HEARTBEAT_MS = MINUTE_MS;
/** The status is written at most this often while markets complete (the end of a fill is always written). */
export const HISTORY_FILL_WRITE_EVERY_MS = 5_000;

/** The first look waits this long after the process starts, so the fill does not join the start-up burst and the market list exists. */
export const HISTORY_FILL_FIRST_DELAY_MS = 90_000;
/** A job that could not start (no whole market list, the lock held by another instance) looks again this often. */
export const HISTORY_FILL_TICK_MS = MINUTE_MS;
/** A fill is one run under a lock; the lock is renewed while it lasts, so this is only how long a dead process keeps it. */
export const HISTORY_FILL_LOCK_TTL_S = 120;

/** A run passes over the markets that are still missing hours up to this many times, and waits between two passes. */
export const HISTORY_FILL_ROUNDS = 3;
export const HISTORY_FILL_ROUND_PAUSE_MS = 10 * MINUTE_MS;
/** This many failed reads in a row end a lane's pass: the upstream is down, the next pass tries again. */
export const HISTORY_FILL_MAX_CONSECUTIVE_FAILURES = 5;

/** The widest history a fill may be asked for: the table keeps 400 days, the pages show at most 90, and the cost grows with the days. */
export const HISTORY_FILL_MAX_DAYS = 30;

/** Funding: paid rates of the past days. */
export const FUNDING_FILL_LOCK = 'poll:perps-history-fill:funding';
export const FUNDING_FILL_DEFAULT_DAYS = 14;
/**
 * The most hourly rates one `fundingHistory` call asks for. Hyperliquid answers 500 rows at most and charges 20 weight
 * plus 1 per 20 rows returned: 480 rows cost 44, 336 rows (14 days) cost 36.
 */
export const FUNDING_FILL_CHUNK_HOURS = 480;
/** Pause between two calls of the native markets' lane (ms): the data provider's `/info` relay, 3 credits a call. */
export const FUNDING_FILL_NATIVE_SPACING_MS = 1_000;
/**
 * Pause between two Hyperliquid calls, whichever lane makes them (ms). What keeps the worst minute of docs/DATA_BUDGET.md
 * section 4.1 is the place of the catch-up reads (`catch-up.ts`): 44 in any minute with the genesis of the bridge reserves,
 * whatever the pace. A shorter pause only asks for it more often.
 */
export const FUNDING_FILL_HL_DEFAULT_SPACING_MS = 60_000;
export const FUNDING_FILL_HL_MIN_SPACING_MS = 10_000;
/** A Hyperliquid call waits at most this long for a place of the catch-up reads before the market is left for the next pass. */
export const FUNDING_FILL_HL_ROOM_WAIT_MS = 30 * MINUTE_MS;
export const FUNDING_FILL_HL_ROOM_POLL_MS = 5_000;

/** Open interest: hourly values from the provider's 30 s samples. */
export const OI_FILL_LOCK = 'poll:perps-history-fill:oi';
export const OI_FILL_DEFAULT_DAYS = 8;
/** `limit` of one `openInterestHistory` call: the provider's maximum. It bills 3 credits whatever the number of rows (measured 2026-12-08). */
export const OI_FILL_PAGE_ROWS = 10_000;
/** Pause between two provider calls (ms): the answers are about 1.1 MB each. */
export const OI_FILL_SPACING_MS = 1_100;
/** One sample every 30 s: 120 an hour. A window asks for at most this many pages (plus two for a denser source). */
export const OI_FILL_SAMPLES_PER_HOUR = 120;
export const OI_FILL_EXTRA_PAGES = 2;
/**
 * A sample whose open interest is under this many dollars is left out of its hour, when the hour has a sample above it.
 * The provider's artefact is an all-zero row (about 6 % of the native markets' samples); a market whose real open
 * interest is small keeps its hours (every sample of the hour is small, so the median of them is kept).
 */
export const OI_FILL_MIN_USD = 1_000;
/** `source` of the rows this fill creates (the column holds 12 characters). */
export const OI_FILL_SOURCE = 'hd-backfill';

/** A depth in days from the environment: a whole number from 1 to `HISTORY_FILL_MAX_DAYS`, else `fallback`. */
export function fillDaysEnv(name: string, fallback: number): number {
  return Math.min(positiveIntEnv(name, fallback), HISTORY_FILL_MAX_DAYS);
}

/** The pace of Hyperliquid calls from the environment, never under `FUNDING_FILL_HL_MIN_SPACING_MS`. */
export function fundingFillHlSpacingMs(): number {
  return Math.max(positiveIntEnv('PERPS_FUNDING_FILL_HL_SPACING_MS', FUNDING_FILL_HL_DEFAULT_SPACING_MS), FUNDING_FILL_HL_MIN_SPACING_MS);
}

/**
 * Whether a fill is switched on: on by default, off with `PERPS_FUNDING_FILL_ENABLED=false` or `PERPS_OI_FILL_ENABLED=false`,
 * and off with the hourly table itself (`PERPS_MARKET_HOURLY_ENABLED=false`: nothing reads what it would fill).
 */
export function historyFillEnabled(kind: HistoryFillKind): boolean {
  return enabledUnlessFalseEnv(kind === 'funding' ? 'PERPS_FUNDING_FILL_ENABLED' : 'PERPS_OI_FILL_ENABLED') && enabledUnlessFalseEnv('PERPS_MARKET_HOURLY_ENABLED');
}

/** How many days back a fill goes: `PERPS_FUNDING_FILL_DAYS` (14) or `PERPS_OI_FILL_DAYS` (8), 1 to 30. */
export function historyFillDays(kind: HistoryFillKind): number {
  return kind === 'funding' ? fillDaysEnv('PERPS_FUNDING_FILL_DAYS', FUNDING_FILL_DEFAULT_DAYS) : fillDaysEnv('PERPS_OI_FILL_DAYS', OI_FILL_DEFAULT_DAYS);
}
