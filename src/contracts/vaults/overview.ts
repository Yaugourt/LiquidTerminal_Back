import { z } from 'zod';
import { valueHistorySchema } from './shared';
import { addressSchema, countAndUsdSchema, nullableNumber, vaultsBlockSchema, vaultsPageSchema } from './status';

/** `GET /vaults/overview`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`. */

export const overviewGlanceSchema = z.object({
  /** HLP once + the open user vaults. */
  totalUsd: z.number(),
  hlp: z.object({ usd: z.number(), share: nullableNumber, innerVaults: z.number().int() }),
  userVaults: z.object({ usd: z.number(), open: z.number().int() }),
  topTen: z.object({ usd: z.number(), shareOfUserVaults: nullableNumber }),
});

/** Size classes of the open user vaults, largest first; they add up to them. */
export const sizeClassSchema = z.object({
  key: z.enum(['1m', '100k', '10k', '1k', 'under1k', 'empty']),
  /** From this value (included) up to the class before. */
  fromUsd: z.number(),
  vaults: z.number().int(),
  usd: z.number(),
  share: nullableNumber,
});
export const overviewSizesSchema = z.object({
  open: z.number().int(),
  worth10k: countAndUsdSchema.extend({ shareOfVaults: nullableNumber }),
  classes: z.array(sizeClassSchema),
});

/** Which vaults the figures of a block cover: those worth `floorUsd` or more, read one by one. Nothing is extrapolated. */
export const readSetSchema = z.object({
  floorUsd: z.number(),
  read: z.number().int(),
  /** Open user vaults worth the floor or more: `read < expected` while the first round is running. */
  expected: z.number().int(),
  usd: z.number(),
  /** Of the value of all open user vaults. */
  shareOfUserVaults: nullableNumber,
});
const namedVault = { address: addressSchema, name: z.string() };
/** Movements of 50 cents or more; under it is rounding. */
export const flowWindowSchema = z.object({
  netUsd: z.number(),
  in: countAndUsdSchema,
  /** Negative dollars. */
  out: countAndUsdSchema,
  largestIn: z.array(z.object({ ...namedVault, usd: z.number() })),
  largestOut: z.array(z.object({ ...namedVault, usd: z.number() })),
});
const gainRow = z.object({ ...namedVault, usd: z.number(), return: nullableNumber, returnReason: z.string().nullable() });
export const gainWindowSchema = z.object({
  netUsd: z.number(),
  gained: countAndUsdSchema,
  /** Negative dollars. */
  lost: countAndUsdSchema,
  largestGains: z.array(gainRow),
  largestLosses: z.array(gainRow),
});
const threeWindows = <T extends z.ZodType>(window: T) => z.object({ day: window, week: window, month: window });

export const largestVaultSchema = z.object({
  ...namedVault,
  leader: addressSchema,
  valueUsd: z.number(),
  createdAt: z.number().int(),
  /** The figures below are null while this vault is not read one by one. */
  depositsOpen: z.boolean().nullable(),
  leaderShare: nullableNumber,
  netFlow30dUsd: nullableNumber,
  gain30dUsd: z.number(),
  return30d: nullableNumber,
  returnReason: z.string().nullable(),
});

/**
 * The 30 days of every vault read, one row a vault, largest first: its return, its deepest fall and its net deposits. A vault
 * without a point in the window has no row.
 */
export const overviewResultsSchema = z.object({
  set: readSetSchema,
  /** Hours between two points of a series: the average of each vault, then the median of the vaults. What happens between two points is not seen. */
  hoursBetweenPoints: nullableNumber,
  rows: z.array(
    z.object({
      ...namedVault,
      valueUsd: z.number(),
      gainUsd: z.number(),
      return: nullableNumber,
      returnReason: z.string().nullable(),
      /** The deepest fall from an earlier high of the compounded return, 0 to -1 (everything lost); a lower bound. Null: not in the reading. */
      deepestFall: nullableNumber,
      netFlowUsd: z.number(),
    })
  ),
});

export const vaultsOverviewSchema = z.object({
  page: vaultsPageSchema,
  glance: vaultsBlockSchema(overviewGlanceSchema),
  /** HLP over time. Its net flows are those of its ledger, as on the HLP page; null (block `partial`) without the ledger. */
  hlp: vaultsBlockSchema(valueHistorySchema),
  sizes: vaultsBlockSchema(overviewSizesSchema),
  flows: vaultsBlockSchema(z.object({ set: readSetSchema, windows: threeWindows(flowWindowSchema) })),
  gains: vaultsBlockSchema(z.object({ set: readSetSchema, windows: threeWindows(gainWindowSchema) })),
  results: vaultsBlockSchema(overviewResultsSchema),
  /** The ten largest open user vaults. */
  largest: vaultsBlockSchema(z.object({ rows: z.array(largestVaultSchema) })),
});
export type VaultsOverview = z.infer<typeof vaultsOverviewSchema>;
