import { z } from 'zod';
import { bookSchema, depositorsSchema, ledgerWindowsSchema, valueHistorySchema } from './shared';
import { addressSchema, nullableNumber, vaultsBlockSchema, vaultsPageSchema } from './status';

/** `GET /vaults/hlp[?positions=all]`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`. */

export const hlpGlanceSchema = z.object({
  address: addressSchema,
  valueUsd: z.number(),
  depositsOpen: z.boolean(),
  /** Hyperliquid documentation. */
  lockupDays: z.number().int(),
  innerVaults: z.number().int(),
  /** From the ledger: the same figure as `flows.month.netUsd`. */
  netFlow30dUsd: nullableNumber,
  return30d: nullableNumber,
});

export const hlpCompositionSchema = z.object({
  valueUsd: z.number(),
  /** USDC lent in Earn by the inner vaults that lend. Null (block `partial`) when not read. */
  earnUsd: nullableNumber,
  earnShare: nullableNumber,
  /** The inner vaults that do not lend. Null with `earnUsd`. */
  otherInnerUsd: nullableNumber,
  otherInnerShare: nullableNumber,
  /** The inner vaults, largest first, then the parent's own account. */
  rows: z.array(
    z.object({
      kind: z.enum(['inner', 'own']),
      address: addressSchema,
      name: z.string(),
      valueUsd: z.number(),
      shareOfHlp: nullableNumber,
      /** What it lends in Earn; 0 when it lends nothing, null when not read. */
      earnUsd: nullableNumber,
      perpAccountUsd: nullableNumber,
      /** Of the vault itself. On the `own` row, of the parent's own perps account: over 30 days the rows add up to the gain of HLP. */
      gain30dUsd: nullableNumber,
      /** Null on the `own` row: since creation the parts do not add up to HLP. */
      gainSinceCreationUsd: nullableNumber,
      gainReason: z.string().nullable(),
    })
  ),
});

export const hlpBookSchema = bookSchema.extend({
  accounts: z.number().int(),
  markets: z.number().int(),
  /** Per market, the long and short of the accounts added with their sign, then the net longs and the net shorts summed apart. */
  netLongUsd: z.number(),
  netShortUsd: z.number(),
  /** Markets where one account is long and another short. */
  marketsBothWays: z.number().int(),
});

export const vaultsHlpSchema = z.object({
  page: vaultsPageSchema,
  glance: vaultsBlockSchema(hlpGlanceSchema),
  history: vaultsBlockSchema(valueHistorySchema),
  composition: vaultsBlockSchema(hlpCompositionSchema),
  /** The 50 largest positions; all of them with `?positions=all`. The head figures always cover all. */
  positions: vaultsBlockSchema(hlpBookSchema),
  /** The one net flow of HLP: only the ledger rows about HLP itself. The withdrawers are inside each window. */
  flows: vaultsBlockSchema(ledgerWindowsSchema),
  depositors: vaultsBlockSchema(depositorsSchema),
});
export type VaultsHlp = z.infer<typeof vaultsHlpSchema>;
export type HlpBook = z.infer<typeof hlpBookSchema>;
export type HlpComposition = z.infer<typeof hlpCompositionSchema>;
