import { z } from 'zod';

/**
 * What every block of the Stablecoins section shares (`GET /stablecoins/overview`, `/supply`, `/peg`, `/flows`,
 * `/reserve-yield`, `/stablecoin?symbol=`).
 *
 * Units everywhere: dollars (`...Usd`; one unit of a counted stablecoin is one dollar in the totals), fractions for shares
 * and changes (0.05 is 5 %), basis points (`...Bp`), epoch milliseconds for times (`...At`, `from`, `to` of a window),
 * `YYYY-MM-DD` for UTC days. A figure that cannot be known is `null`, never 0, and a machine code says why.
 *
 * No date is a constant: a figure is live, or `stale` with the time of its last reading.
 */

/**
 * - `ok`: every input was read within its limit.
 * - `partial`: an input or a part of the figures is missing; `reasons` says which.
 * - `stale`: a figure comes from a last reading past its limit; `readAt` dates it. Wins over `partial`.
 * - `unavailable`: nothing to show; `data` and `readAt` are null: print no reading time.
 */
export const stableStatusSchema = z.enum(['ok', 'partial', 'stale', 'unavailable']);
export type StableStatus = z.infer<typeof stableStatusSchema>;

/** Machine codes of `reasons` and of every `...Reason`. Plain strings on the wire: a later version adds codes without breaking a reader. */
export const STABLE_REASON = {
  /** A figure comes from a last reading kept, past its limit. */
  COPY_STALE: 'STABLE_COPY_STALE',
  LIST_NO_DATA: 'STABLE_LIST_NO_DATA',
  SUPPLY_NO_DATA: 'STABLE_SUPPLY_NO_DATA',
  /** The maximum supply of a counted stablecoin is not read yet: its real supply, and the total, cannot be given. */
  MAX_SUPPLY_NO_DATA: 'STABLE_MAX_SUPPLY_NO_DATA',
  SPOT_BALANCES_NO_DATA: 'STABLE_SPOT_BALANCES_NO_DATA',
  BOOKS_NO_DATA: 'STABLE_BOOKS_NO_DATA',
  CANDLES_NO_DATA: 'STABLE_CANDLES_NO_DATA',
  FLOWS_NO_DATA: 'STABLE_FLOWS_NO_DATA',
  /** The 24 hours are longer than one read: the next request goes on. Ask again in some seconds. */
  FLOWS_READING: 'STABLE_FLOWS_READING',
  LEDGER_NO_DATA: 'STABLE_LEDGER_NO_DATA',
  MINTS_NO_DATA: 'STABLE_MINTS_NO_DATA',
  HIP3_NO_DATA: 'STABLE_HIP3_NO_DATA',
  HOLDERS_NO_DATA: 'STABLE_HOLDERS_NO_DATA',
  RESERVE_DAYS_NO_DATA: 'STABLE_RESERVE_DAYS_NO_DATA',
  /** The hourly record of the flows is switched off (`STABLE_FLOWS_HOURLY_ENABLED=false`): its history is not served. */
  FLOWS_HISTORY_OFF: 'STABLE_FLOWS_HISTORY_OFF',

  /** The two readings of a supply differ by more than the tolerance. */
  PROOF_DIFFERS: 'STABLE_PROOF_DIFFERS',
  /** The declared maximum is the largest number the field holds, not a limit. */
  PLACEHOLDER_MAXIMUM: 'STABLE_PLACEHOLDER_MAXIMUM',
  /** The balance of a system address or of a genesis holder never circulated: its amount is neither shown nor summed. */
  PLACEHOLDER_BALANCE: 'STABLE_PLACEHOLDER_BALANCE',
  /** No rule gives the supply of USDC on HyperCore: USDC is counted by its reserve. */
  CORE_SUPPLY_NOT_READABLE: 'STABLE_CORE_SUPPLY_NOT_READABLE',
  /** Linked to HyperEVM, its supply is not checked: not counted. */
  LINKED_NOT_CHECKED: 'STABLE_LINKED_NOT_CHECKED',
  /** Not linked to HyperEVM: no rule gives its supply, and Hyperliquid gives no declared maximum. */
  NOT_LINKED: 'STABLE_NOT_LINKED',
  /** The proof by the system address holds for USDT0 and USDE only. */
  PROOF_NOT_FOR_USDC: 'STABLE_PROOF_NOT_FOR_USDC',

  /** USDC is what the others are priced in. */
  UNIT_OF_QUOTE: 'STABLE_UNIT_OF_QUOTE',
  NO_USDC_PAIR: 'STABLE_NO_USDC_PAIR',
  /** The pair of a stablecoin that is not counted is not given as a dollar price. */
  NOT_A_DOLLAR_PRICE: 'STABLE_NOT_A_DOLLAR_PRICE',
  /** Bid and ask are 100 bp or more apart: no mid. */
  WIDE_SPREAD: 'STABLE_WIDE_SPREAD',
  BOOK_ONE_SIDED: 'STABLE_BOOK_ONE_SIDED',
  /** The 20 levels a side the public book gives cannot take this order. */
  BOOK_TOO_SHORT: 'STABLE_BOOK_TOO_SHORT',

  /** The reserve and the spot balances were not read at the same moment: "outside spot" is not given, hide its panel. */
  NOT_SAME_MOMENT: 'STABLE_NOT_SAME_MOMENT',
  /** The spot balances read more than the reserve of the same moment. */
  SPOT_OVER_RESERVE: 'STABLE_SPOT_OVER_RESERVE',

  /** Sends to the system address are counted, not where their USDC goes once on HyperEVM: none is called a withdrawal. */
  WITHDRAWALS_NOT_FOLLOWED: 'STABLE_WITHDRAWALS_NOT_FOLLOWED',
  /** The ledger of the system address is the HyperEVM route alone: no net flow of HyperCore as a whole. */
  OTHER_ROUTES_NOT_READ: 'STABLE_OTHER_ROUTES_NOT_READ',
  /** The public node serves recent blocks only, 1,000 at a time: no mint or burn over a whole day. */
  MINTS_RECENT_BLOCKS_ONLY: 'STABLE_MINTS_RECENT_BLOCKS_ONLY',
  /** This window needs a stored series, which does not exist. */
  WINDOW_NOT_STORED: 'STABLE_WINDOW_NOT_STORED',
  /** The list of the USDC holders (1.5 million rows) is not read. */
  HOLDERS_LIST_NOT_READ: 'STABLE_HOLDERS_LIST_NOT_READ',
  /** No free source says which stablecoins are aligned. */
  ALIGNED_NOT_READABLE: 'STABLE_ALIGNED_NOT_READABLE',

  /** Too few daily readings of the reserve inside the interval for a rate. The public node keeps no past balance. */
  RATE_NOT_ENOUGH_DAYS: 'STABLE_RATE_NOT_ENOUGH_DAYS',
  /** No day of the reserve is recorded yet. */
  RESERVE_DAYS_NONE_YET: 'STABLE_RESERVE_DAYS_NONE_YET',
} as const;

const dataIsNullExactlyWhenUnavailable = (block: unknown): boolean => {
  const { status, data } = block as { status: StableStatus; data: unknown };
  return (status === 'unavailable') === (data === null);
};

/**
 * A block: one panel of a page. `readAt` is when its OLDEST input was read, `readTo` its newest: print one time, or both
 * when they differ, and write the date when it is not today's. Never the time the answer was built.
 */
export function stableBlockSchema<T extends z.ZodType>(data: T) {
  return z
    .object({
      status: stableStatusSchema,
      readAt: z.number().int().nullable(),
      readTo: z.number().int().nullable(),
      reasons: z.array(z.string()),
      data: data.nullable(),
    })
    .refine(dataIsNullExactlyWhenUnavailable, { message: 'data is null exactly when the block is unavailable' });
}
export interface StableBlock<T> {
  status: StableStatus;
  readAt: number | null;
  readTo: number | null;
  reasons: string[];
  data: T | null;
}

/** The state of the whole page, for the top bar and the signal of an old reading. */
export const stablePageSchema = z.object({
  oldestReadAt: z.number().int().nullable(),
  oldestBlock: z.string().nullable(),
  newestReadAt: z.number().int().nullable(),
  /** True: show the old-reading signal and name `staleBlocks`. */
  stale: z.boolean(),
  staleBlocks: z.array(z.string()),
  partialBlocks: z.array(z.string()),
  unavailableBlocks: z.array(z.string()),
});
export type StablePage = z.infer<typeof stablePageSchema>;

export const nullableNumber = z.number().nullable();
export const nullableTime = z.number().int().nullable();
export const nullableReason = z.string().nullable();
export const addressSchema = z.string().regex(/^0x[0-9a-f]{40}$/);
export const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const count = z.number().int();
