import { z } from 'zod';
import { bookFiguresSchema, countedSchema, countedSymbolSchema, creditedSchema, dailyHistorySchema, notReadSchema, reserveSchema, reserveYieldSchema, roleSchema, supplySymbolSchema } from './shared';
import { addressSchema, count, nullableNumber, nullableReason, stableBlockSchema, stablePageSchema } from './status';

/** `GET /stablecoins/overview`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`. */

export const overviewRowSchema = z.object({
  symbol: countedSymbolSchema,
  basis: z.enum(['reserve', 'realSupply']),
  /** The contract of its ERC-20 on HyperEVM. */
  contract: addressSchema,
  /** Null without the supplies. */
  supplyUsd: nullableNumber,
  /** Mid of its pair against USDC; null for USDC, the unit of quote. */
  price: nullableNumber,
  gapBp: nullableNumber,
  volume24hUsd: nullableNumber,
  priceReason: nullableReason,
  holders: count.nullable(),
  /** In the spot balances of HyperCore: not a share of the supply. */
  onSpotUnits: nullableNumber,
});
export type OverviewRow = z.infer<typeof overviewRowSchema>;

export const stableOverviewSchema = z.object({
  page: stablePageSchema,
  counted: stableBlockSchema(countedSchema),
  /** Spot balances by UTC day. `others`: USDT0 and USDE together, from the first day both are read. */
  history: stableBlockSchema(z.object({ usdc: dailyHistorySchema, others: dailyHistorySchema })),
  reserve: stableBlockSchema(reserveSchema),
  table: stableBlockSchema(z.object({ rows: z.array(overviewRowSchema) })),
  /** The pairs of the counted stablecoins against USDC. */
  books: stableBlockSchema(z.object({ rows: z.array(bookFiguresSchema.extend({ symbol: supplySymbolSchema })) })),
  /** USDC credited to HyperCore over the last 24 full hours: the figure of the Flows page. Not a net flow. */
  credited: stableBlockSchema(creditedSchema.extend({ notRead: notReadSchema })),
  reserveYield: stableBlockSchema(reserveYieldSchema),
  roles: stableBlockSchema(z.object({ rows: z.array(roleSchema) })),
});
export type StableOverview = z.infer<typeof stableOverviewSchema>;
