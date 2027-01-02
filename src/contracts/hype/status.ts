import { z } from 'zod';

/**
 * What every block of the HYPE section shares (`GET /hype/overview`, `/hype/supply`, `/hype/buybacks`, `/hype/revenue`).
 *
 * Units everywhere: dollars for money (`...Usd`), HYPE for amounts (`...Hype` or `hype`), fractions for shares and changes
 * (0.05 is 5 %), epoch milliseconds for times (`...At`), `YYYY-MM-DD` in UTC for days. A figure that cannot be known is
 * `null`, never 0, and the block says why in `reasons`.
 */

/**
 * - `ok`: every input was read within its cadence.
 * - `partial`: an input or a part of the figures is missing; `reasons` says which.
 * - `stale`: a figure comes from a last reading older than three of its cadences (its source is down); `readAt` is the date
 *   of that reading. `stale` wins over `partial`, so a block with an old figure never says anything milder.
 * - `unavailable`: nothing to show; `data` is null.
 */
export const hypeStatusSchema = z.enum(['ok', 'partial', 'stale', 'unavailable']);
export type HypeStatus = z.infer<typeof hypeStatusSchema>;

/**
 * `hyperliquid`: Hyperliquid's public API. `hypedexer`: HypeDexer. `explorer`: a public block explorer's lists (holders,
 * fee counter, spot auctions). `liquidterminal`: our own table of the fund's days.
 */
export const hypeSourceSchema = z.enum(['hyperliquid', 'hypedexer', 'explorer', 'liquidterminal']);
export type HypeSource = z.infer<typeof hypeSourceSchema>;

/** Machine codes of `reasons`. Plain strings on the wire: a later version adds codes without breaking a reader. */
export const HYPE_REASON = {
  /** A figure comes from a last reading kept, older than three cadences: the source is down or behind. */
  COPY_STALE: 'HYPE_COPY_STALE',
  SPOT_NO_DATA: 'HYPE_SPOT_NO_DATA',
  TOKEN_NO_DATA: 'HYPE_TOKEN_NO_DATA',
  FUND_NO_DATA: 'HYPE_FUND_NO_DATA',
  SYSTEM_NO_DATA: 'HYPE_SYSTEM_NO_DATA',
  VALIDATORS_NO_DATA: 'HYPE_VALIDATORS_NO_DATA',
  DELEGATIONS_NO_DATA: 'HYPE_DELEGATIONS_NO_DATA',
  CANDLES_NO_DATA: 'HYPE_CANDLES_NO_DATA',
  /** The HYPE/USDC volume of a day, or of every day, was not read. */
  VOLUME_NO_DATA: 'HYPE_VOLUME_NO_DATA',
  /** The highest and lowest prices of a day, or of every day, were not read. */
  RANGE_NO_DATA: 'HYPE_RANGE_NO_DATA',
  LEDGER_NO_DATA: 'HYPE_LEDGER_NO_DATA',
  HOLDERS_NO_DATA: 'HYPE_HOLDERS_NO_DATA',
  /** The daily check of the launch wallets has not run yet. */
  LAUNCH_NO_DATA: 'HYPE_LAUNCH_NO_DATA',
  INCOME_NO_DATA: 'HYPE_INCOME_NO_DATA',
  /** The stored days of the fund could not be read, or the table has none yet. */
  FUND_DAYS_NO_DATA: 'HYPE_FUND_DAYS_NO_DATA',
  /** The running UTC day of the fund could not be read. */
  FUND_TODAY_NO_DATA: 'HYPE_FUND_TODAY_NO_DATA',
  /** Some days of the span were not read whole: they are listed in `missing`, and are in no total. */
  FUND_DAYS_MISSING: 'HYPE_FUND_DAYS_MISSING',
  /** Some days hold executions without a trade id, which cannot be told from duplicates: listed in `unverifiedDays`, in no total. */
  FUND_FILLS_UNVERIFIED: 'HYPE_FUND_FILLS_UNVERIFIED',
  /** One origin of the income at least has no reading at all (see `origins[].state`). */
  INCOME_ORIGIN_NOT_READ: 'HYPE_INCOME_ORIGIN_NOT_READ',
  /** The fee counter stopped advancing: the income ends two days ago or more. */
  INCOME_BEHIND: 'HYPE_INCOME_BEHIND',
  /** The fee counter (perps, spot) starts after the first spot auctions: the days before it hold auctions only and have no total. */
  INCOME_FEES_START_LATER: 'HYPE_INCOME_FEES_START_LATER',
  /** Days of the window lack an origin that had started: they are in the sums for what they hold, and in no mean. */
  INCOME_DAYS_INCOMPLETE: 'HYPE_INCOME_DAYS_INCOMPLETE',
  /** The HIP-3 auction list came back at its row limit: older auctions may be missing. */
  INCOME_HIP3_MAY_BE_CUT: 'HYPE_INCOME_HIP3_MAY_BE_CUT',
  /** When the spot auction list was last renewed is not known yet (the first minute after a start). */
  INCOME_HIP1_READ_TIME_UNKNOWN: 'HYPE_INCOME_HIP1_READ_TIME_UNKNOWN',
  /** The income of the vault or of the deployers is not published by origin: the amount is null, not 0. */
  RECIPIENT_NOT_PUBLISHED: 'HYPE_RECIPIENT_NOT_PUBLISHED',
  /** The window ends before the first day known of this origin (`firstDay`): it had not started, or its source does not reach back. */
  ORIGIN_BEFORE_FIRST_DAY: 'HYPE_ORIGIN_BEFORE_FIRST_DAY',
  /** The origin was not read for this window. */
  ORIGIN_NOT_READ: 'HYPE_ORIGIN_NOT_READ',
  /** A day before the reach of the free API; the one-time history fill has not read it. */
  DAY_BEYOND_FREE_HISTORY: 'HYPE_DAY_BEYOND_FREE_HISTORY',
  /** A day read in part only. */
  DAY_INCOMPLETE: 'HYPE_DAY_INCOMPLETE',
  /** A day read, whose executions carry no trade id in part or in full. */
  DAY_UNVERIFIED: 'HYPE_DAY_UNVERIFIED',
  /** A day the daily job has not read yet. */
  DAY_NOT_READ_YET: 'HYPE_DAY_NOT_READ_YET',
  /** What makes up the gap is not known. */
  CAUSE_NOT_ESTABLISHED: 'HYPE_CAUSE_NOT_ESTABLISHED',
} as const;

const dataIsNullExactlyWhenUnavailable = (block: unknown): boolean => {
  const { status, data } = block as { status: HypeStatus; data: unknown };
  return (status === 'unavailable') === (data === null);
};

/**
 * A block: one panel of a page.
 * - `readAt` is when the OLDEST input of the block was read, `readTo` the newest: print "read hh:mm" from `readAt`, or
 *   "hh:mm to hh:mm" when they differ. Never the time the answer was built. Null when no input has a known time.
 * - `source` lists where the figures come from, `reasons` why the block is not `ok` (or a caveat of an `ok` one).
 */
export function hypeBlockSchema<T extends z.ZodType>(data: T) {
  return z
    .object({
      status: hypeStatusSchema,
      readAt: z.number().int().nullable(),
      readTo: z.number().int().nullable(),
      source: z.array(hypeSourceSchema),
      reasons: z.array(z.string()),
      data: data.nullable(),
    })
    .refine(dataIsNullExactlyWhenUnavailable, { message: 'data is null exactly when the block is unavailable' });
}
export interface HypeBlock<T> {
  status: HypeStatus;
  readAt: number | null;
  readTo: number | null;
  source: HypeSource[];
  reasons: string[];
  data: T | null;
}

/**
 * The state of the whole page, for the top bar. "Everything is fresh" may be written only when `stale` is false AND
 * `unavailableBlocks` is empty; else name the oldest block and print `oldestReadAt`.
 */
export const hypePageSchema = z.object({
  /** The oldest `readAt` of the page's blocks, and the block that holds it. */
  oldestReadAt: z.number().int().nullable(),
  oldestBlock: z.string().nullable(),
  /** The newest `readTo` of the page's blocks. */
  newestReadAt: z.number().int().nullable(),
  stale: z.boolean(),
  staleBlocks: z.array(z.string()),
  partialBlocks: z.array(z.string()),
  unavailableBlocks: z.array(z.string()),
});
export type HypePage = z.infer<typeof hypePageSchema>;

export const nullableNumber = z.number().nullable();
export const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const nullableDay = daySchema.nullable();
export const addressSchema = z.string().regex(/^0x[0-9a-f]{40}$/);
