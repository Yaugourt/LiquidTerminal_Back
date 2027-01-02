import { z } from 'zod';

/**
 * What every block of the Vaults section shares (`GET /vaults/overview`, `/vaults/hlp`, `/vaults/user-vaults`,
 * `/vaults/vault`).
 *
 * Units everywhere: dollars (`...Usd`), fractions for shares and returns (0.05 is 5 %), epoch milliseconds for times
 * (`...At`, `from`, `to`). A figure that cannot be known is `null`, never 0, and a machine code says why.
 *
 * Value, net flow, gain and return are four separate figures, each with its window. A return is time weighted and never
 * annualised. HLP is counted once, its inner vaults are in it. Closed vaults are in no total. A name or a description is
 * the text its leader wrote: a label to print as plain text, never a statement of ours.
 */

/**
 * - `ok`: every input was read within its limit.
 * - `partial`: an input or a part of the figures is missing; `reasons` says which.
 * - `stale`: a figure comes from a last reading past its limit; `readAt` dates it. Wins over `partial`.
 * - `unavailable`: nothing to show; `data` is null.
 */
export const vaultsStatusSchema = z.enum(['ok', 'partial', 'stale', 'unavailable']);
export type VaultsStatus = z.infer<typeof vaultsStatusSchema>;

/** Machine codes of `reasons` and of every `...Reason`. Plain strings on the wire: a later version adds codes without breaking a reader. */
export const VAULTS_REASON = {
  /** A figure comes from a last reading kept, past its limit. */
  COPY_STALE: 'VAULTS_COPY_STALE',
  /** Hyperliquid has not rewritten its list of vaults for more than three hours. */
  LIST_FILE_OLD: 'VAULTS_LIST_FILE_OLD',
  LIST_NO_DATA: 'VAULTS_LIST_NO_DATA',
  HLP_NO_DATA: 'VAULTS_HLP_NO_DATA',
  LEDGER_NO_DATA: 'VAULTS_LEDGER_NO_DATA',
  INNER_NO_DATA: 'VAULTS_INNER_NO_DATA',
  ACCOUNTS_NO_DATA: 'VAULTS_ACCOUNTS_NO_DATA',
  EARN_NO_DATA: 'VAULTS_EARN_NO_DATA',
  /** No vault of the read set has been read yet. */
  READINGS_NO_DATA: 'VAULTS_READINGS_NO_DATA',
  /** Some vaults of the read set are not read yet: the block gives how many are, and adds nothing for the others. */
  READINGS_INCOMPLETE: 'VAULTS_READINGS_INCOMPLETE',
  /** The ledger is longer than one read: its newest rows are not in yet. */
  LEDGER_CUT: 'VAULTS_LEDGER_CUT',
  /** This vault could not be read (its own details). */
  VAULT_NO_DATA: 'VAULTS_VAULT_NO_DATA',
  /** The read is waiting for Hyperliquid's request budget: ask again in some seconds. */
  READ_QUEUED: 'VAULTS_READ_QUEUED',
  /** The series since creation starts at a value of zero: no net flow and no return is derived from it. */
  SINCE_CREATION: 'VAULTS_SINCE_CREATION',
  /** HLP's net flow comes from its ledger, read over about 30 days. */
  LEDGER_30_DAYS: 'VAULTS_LEDGER_30_DAYS',
  /** The value was zero at the start of an interval: a return has no base. */
  RETURN_NO_BASE: 'VAULTS_RETURN_NO_BASE',
  /** The gain and the return have opposite signs (one weighs dollars, the other intervals): the return is not given. */
  RETURN_DISAGREES: 'VAULTS_RETURN_DISAGREES',
  /** The vault has no point in this window. */
  NO_SERIES: 'VAULTS_NO_SERIES',
  /** The parent's own account has no gain of its own: the gain is HLP's. */
  PARENT_ACCOUNT: 'VAULTS_PARENT_ACCOUNT',
} as const;

const dataIsNullExactlyWhenUnavailable = (block: unknown): boolean => {
  const { status, data } = block as { status: VaultsStatus; data: unknown };
  return (status === 'unavailable') === (data === null);
};

/**
 * A block: one panel of a page. `readAt` is when its OLDEST input was read, `readTo` its newest: print one time, or both
 * when they differ, and write the date when it is not today's. Never the time the answer was built.
 */
export function vaultsBlockSchema<T extends z.ZodType>(data: T) {
  return z
    .object({
      status: vaultsStatusSchema,
      readAt: z.number().int().nullable(),
      readTo: z.number().int().nullable(),
      reasons: z.array(z.string()),
      data: data.nullable(),
    })
    .refine(dataIsNullExactlyWhenUnavailable, { message: 'data is null exactly when the block is unavailable' });
}
export interface VaultsBlock<T> {
  status: VaultsStatus;
  readAt: number | null;
  readTo: number | null;
  reasons: string[];
  data: T | null;
}

/** The state of the whole page, for the top bar and the signal of an old reading. */
export const vaultsPageSchema = z.object({
  oldestReadAt: z.number().int().nullable(),
  oldestBlock: z.string().nullable(),
  newestReadAt: z.number().int().nullable(),
  /** True: show the old-reading signal and name `staleBlocks`. */
  stale: z.boolean(),
  staleBlocks: z.array(z.string()),
  partialBlocks: z.array(z.string()),
  unavailableBlocks: z.array(z.string()),
  /**
   * When Hyperliquid wrote the list of all vaults that the page uses; the figures of that list are of this time, not of our
   * read. Null when not given, or when the page does not use the list.
   */
  listWrittenAt: z.number().int().nullable(),
});
export type VaultsPage = z.infer<typeof vaultsPageSchema>;

export const nullableNumber = z.number().nullable();
export const nullableTime = z.number().int().nullable();
export const addressSchema = z.string().regex(/^0x[0-9a-f]{40}$/);
export const countAndUsdSchema = z.object({ vaults: z.number().int(), usd: z.number() });
export type CountAndUsd = z.infer<typeof countAndUsdSchema>;
