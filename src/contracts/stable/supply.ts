import { z } from 'zod';
import { countedSchema, countedSymbolSchema, dailyHistorySchema, realSupplySchema, reserveSchema, topHoldersSchema } from './shared';
import { addressSchema, count, nullableNumber, nullableReason, stableBlockSchema, stablePageSchema } from './status';

/** `GET /stablecoins/supply`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`. */

/** Every listed stablecoin but USDC. */
export const listedRowSchema = z.object({
  symbol: z.string(),
  name: z.string().nullable(),
  tokenId: z.string(),
  status: z.enum(['counted', 'linkedNotChecked', 'notLinked']),
  contract: addressSchema.nullable(),
  realSupplyUnits: nullableNumber,
  realSupplyReason: nullableReason,
  /** What its deployer declared at most; null with its reason when it is a placeholder or not read. */
  declaredMaximum: nullableNumber,
  declaredMaximumReason: nullableReason,
  price: nullableNumber,
  priceReason: nullableReason,
  volume24hUsd: nullableNumber,
});
export type ListedRow = z.infer<typeof listedRowSchema>;

const byAddress = z.object({ address: addressSchema, usd: z.number(), count });
const sideSchema = z.object({
  usd: z.number(),
  count,
  largestUsd: z.number(),
  addresses: count,
  top: z.array(byAddress),
  /** The other addresses, together. */
  rest: z.object({ addresses: count, usd: z.number(), count }),
});
/**
 * USDC minted and burned on HyperEVM over the last 900 blocks, about 15 minutes. NOT a trend: no net, no figure a day, and no
 * longer window until a stored series exists.
 */
export const mintsSchema = z.object({
  blocks: z.object({ from: count, to: count, count }),
  from: z.number().int(),
  to: z.number().int(),
  /** Per recipient. */
  minted: sideSchema,
  /** Per sender. */
  burned: sideSchema,
});
export type Mints = z.infer<typeof mintsSchema>;

const perSymbol = <T extends z.ZodType>(value: T) => z.object({ USDC: value, USDT0: value, USDE: value });
export const stableSupplySchema = z.object({
  page: stablePageSchema,
  counted: stableBlockSchema(countedSchema),
  /** USDC has no supply readable on HyperCore (`usdcReason`) and no proof by the system address. */
  realSupply: stableBlockSchema(z.object({ usdcReason: z.string(), rows: z.array(realSupplySchema) })),
  /** Spot balances by UTC day. */
  history: stableBlockSchema(perSymbol(dailyHistorySchema.nullable())),
  reserve: stableBlockSchema(reserveSchema.extend({ hip2Usd: nullableNumber })),
  mints: stableBlockSchema(mintsSchema),
  listed: stableBlockSchema(z.object({ rows: z.array(listedRowSchema), notLinked: count })),
  /** Number of holders by UTC day. */
  holders: stableBlockSchema(perSymbol(dailyHistorySchema.nullable())),
  topHolders: stableBlockSchema(z.object({ rows: z.array(topHoldersSchema), notRead: z.array(z.object({ symbol: countedSymbolSchema, reason: z.string() })) })),
});
export type StableSupply = z.infer<typeof stableSupplySchema>;
