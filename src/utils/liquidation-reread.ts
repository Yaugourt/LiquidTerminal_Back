/**
 * The bounded re-read of liquidations (see LiquidationRereadService): its bounds, the shape of its
 * summary, the rule of its window and the parser of its script's arguments. Pure on purpose (no
 * client, no database, no Redis), so the script and the tests load it for free.
 */
import { LiquidationRereadRefusedError } from '../errors/liquidationReread.errors';

/**
 * A week at most per call. The pages saved on 2026-12-08 hold about 30 pages of 1,000 rows per
 * day, so a week is about 210 pages, well under REREAD_MAX_PAGES: a window this wide ends on
 * its own start, not on the page cap, on an ordinary week.
 */
export const REREAD_MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The provider's page size: the most rows one call returns, so the fewest calls (and base credits). */
export const REREAD_PAGE_SIZE = 1000;

/**
 * At most this many provider calls per pass (about 41,000 credits at 102 a page). A hard stop
 * for a window that turns out far busier than a week of ordinary days, or for a provider that
 * ignores the window and keeps paging: the pass ends, says so, and can be run again narrower.
 */
export const REREAD_MAX_PAGES = 400;

/**
 * Pause between two pages: 60 calls a minute at most (600 weight, under the 1,000 per minute the
 * liquidations client allows), and never a burst on a paid provider.
 */
export const REREAD_PAGE_DELAY_MS = 1000;

/** Extra tries of one page after a failure. The client already retries inside each try. */
export const REREAD_MAX_RETRIES_PER_PAGE = 2;

/** Pause before a retry of a page: longer than the page delay, a failing provider is given room. */
export const REREAD_RETRY_DELAY_MS = 3000;

/**
 * The pass stops at this many failed tries in a row (a success resets the count). With the page
 * retries above it is the same number: a page tried three times and failing three times ends the
 * pass; it also catches failures spread over several pages that never recover for long.
 */
export const REREAD_MAX_CONSECUTIVE_ERRORS = 3;

/** What the provider bills a call: 2 credits plus 1 per 10 rows (measured, `docs/DATA_BUDGET.md`). */
const CALL_BASE_CREDITS = 2;
const ROWS_PER_CREDIT = 10;

/** Credits one answered call costs by the repo's measured rule: 2 + ceil(rows / 10). */
export function estimateCallCredits(rows: number): number {
  return CALL_BASE_CREDITS + Math.ceil(rows / ROWS_PER_CREDIT);
}

/**
 * Why a pass ended.
 * - `window_read`: the whole window was read (the provider has no more rows, or the oldest row
 *   read is older than the window's start).
 * - `page_cap`: REREAD_MAX_PAGES calls were made and the window was not finished.
 * - `provider_errors`: REREAD_MAX_CONSECUTIVE_ERRORS failed tries in a row.
 * - `cursor_unusable`: the provider said there were more rows but gave no new cursor to continue.
 * - `write_failed`: the database refused a page; the pages before it are written (apply).
 */
export type RereadStopReason =
  | 'window_read'
  | 'page_cap'
  | 'provider_errors'
  | 'cursor_unusable'
  | 'write_failed';

/** What a pass did. Counts are exactly what an apply writes, also in a dry run. */
export interface RereadSummary {
  mode: 'dry-run' | 'apply';
  /** The window asked for, ISO UTC, both ends included. */
  window: { from: string; to: string };
  pagesRead: number;
  /** Rows the provider returned, the ones outside the window and the invalid ones included. */
  rowsRead: number;
  /** Rows returned outside the window (the provider's window filter is not relied on). Not written. */
  rowsOutsideWindow: number;
  /** In-window rows the row mapping refuses (a missing key, a fractional tid). Not written. */
  rowsInvalid: number;
  /** Distinct tids of the rows that went to the write, over the whole pass. */
  distinctTids: number;
  /** New tids written. */
  inserted: number;
  /** Stored liquidator-only rows replaced by their priced twin. */
  replaced: number;
  /**
   * Tids of a page that changed nothing. Counted per page like the daily backfill's: a tid that
   * comes on two pages (a pair cut by a page boundary) is `skipped` or `replaced` on the second,
   * so inserted + replaced + skipped is the sum of the pages' distinct tids, and can exceed
   * `distinctTids` by those tids.
   */
  skipped: number;
  /** Derived from the repo's rule for the answered calls, not read from the provider's bill. */
  estimatedCredits: number;
  /** True when the whole window was read (`stopReason` is `window_read`). */
  endedAtWindowEnd: boolean;
  stopReason: RereadStopReason;
  /** Time of the oldest row read, ISO UTC: to go on after a stop, run again with `--to` set to it. */
  oldestRowTime: string | null;
  /** Failed provider tries over the pass (a try that failed and was retried counts). */
  providerErrors: number;
  /** The database error when `stopReason` is `write_failed`, else null. */
  error: string | null;
}

/**
 * The window rule, one place for the service and the script: two valid instants, `from` before
 * `to`, at most REREAD_MAX_WINDOW_MS apart.
 * @throws LiquidationRereadRefusedError
 */
export function assertValidWindow(from: Date, to: Date): void {
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime())) {
    throw new LiquidationRereadRefusedError('INVALID_WINDOW', 'The window needs two valid instants');
  }
  if (from.getTime() >= to.getTime()) {
    throw new LiquidationRereadRefusedError('INVALID_WINDOW', 'The window must start before it ends (from < to)');
  }
  if (to.getTime() - from.getTime() > REREAD_MAX_WINDOW_MS) {
    throw new LiquidationRereadRefusedError(
      'WINDOW_TOO_LONG',
      `The window is wider than ${REREAD_MAX_WINDOW_MS / 86_400_000} days: read it in several passes`
    );
  }
}

/** Seconds, then optional milliseconds, then a literal Z: no offset, no local time, no date alone. */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function parseInstant(name: string, raw: string): Date {
  if (!ISO_UTC.test(raw)) {
    throw new LiquidationRereadRefusedError(
      'INVALID_ARGUMENT',
      `--${name} must be an ISO instant in UTC ending with Z, like 2026-12-08T03:30:00Z`
    );
  }
  const date = new Date(raw);
  // A date that does not exist (the 30th of February) rolls over instead of failing: compare back.
  const [seconds, fraction = ''] = raw.slice(0, -1).split('.');
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== `${seconds}.${fraction.padEnd(3, '0')}Z`) {
    throw new LiquidationRereadRefusedError('INVALID_ARGUMENT', `--${name} is not a real date: ${raw}`);
  }
  return date;
}

/** The arguments of `npm run liquidations:reread`, validated. */
export interface RereadArguments {
  from: Date;
  to: Date;
  apply: boolean;
}

/**
 * Parse `--from=<ISO>Z --to=<ISO>Z [--apply]` (a value may also follow its flag after a space).
 * Strict: both instants are required, nothing unknown or repeated is accepted, `--apply` takes no
 * value, and the window obeys {@link assertValidWindow}.
 * @param argv the arguments after the script's name
 * @throws LiquidationRereadRefusedError
 */
export function parseRereadArguments(argv: readonly string[]): RereadArguments {
  const values = new Map<string, string>();
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const match = /^--(from|to|apply)(?:=(.*))?$/.exec(arg);
    if (!match) {
      throw new LiquidationRereadRefusedError('INVALID_ARGUMENT', `Unknown argument: ${arg}`);
    }
    const [, name, inline] = match;
    if (name === 'apply') {
      if (inline !== undefined) {
        throw new LiquidationRereadRefusedError('INVALID_ARGUMENT', '--apply takes no value');
      }
      if (apply) throw new LiquidationRereadRefusedError('INVALID_ARGUMENT', '--apply is given twice');
      apply = true;
      continue;
    }
    if (values.has(name)) {
      throw new LiquidationRereadRefusedError('INVALID_ARGUMENT', `--${name} is given twice`);
    }
    const value = inline ?? argv[++i];
    if (value === undefined || value.startsWith('--')) {
      throw new LiquidationRereadRefusedError('INVALID_ARGUMENT', `--${name} needs a value`);
    }
    values.set(name, value);
  }
  const rawFrom = values.get('from');
  const rawTo = values.get('to');
  if (rawFrom === undefined || rawTo === undefined) {
    throw new LiquidationRereadRefusedError('INVALID_ARGUMENT', 'Both --from and --to are required');
  }
  const from = parseInstant('from', rawFrom);
  const to = parseInstant('to', rawTo);
  assertValidWindow(from, to);
  return { from, to, apply };
}
