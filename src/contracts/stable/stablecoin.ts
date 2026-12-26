import { z } from 'zod';
import { bookFiguresSchema, countedSymbolSchema, dailyHistorySchema, deviationSchema, hip3UseSchema, realSupplySchema, reserveSchema, reserveYieldSchema, roleSchema, topHoldersSchema } from './shared';
import { addressSchema, count, nullableNumber, stableBlockSchema, stablePageSchema } from './status';

/**
 * `GET /stablecoins/stablecoin?symbol=USDC|USDT0|USDE[&history=]` (any case), in the `{ success: true, data }` envelope.
 * Units and rules: `status.ts`. A block that is `null` does not apply to this stablecoin: no panel.
 *
 * 404 `STABLE_NOT_COUNTED` with `stablecoin: { symbol, tokenId }`: listed, not counted: "No page for X". 404
 * `STABLE_UNKNOWN_SYMBOL`: anything else; what was asked is not repeated in the answer.
 */

export const stablecoinSchema = z.object({
  page: stablePageSchema,
  identity: z.object({
    symbol: countedSymbolSchema,
    tokenId: z.string(),
    basis: z.enum(['reserve', 'realSupply']),
    contract: addressSchema,
    systemAddress: addressSchema,
    /** The pages of the section, for the switch. */
    symbols: z.array(countedSymbolSchema),
    alignedReason: z.string(),
  }),
  /** USDC only. */
  reserve: stableBlockSchema(reserveSchema).nullable(),
  /** USDT0 and USDE only. */
  realSupply: stableBlockSchema(realSupplySchema).nullable(),
  /** Its pair against USDC. USDT0 and USDE only. */
  market: stableBlockSchema(bookFiguresSchema.extend({ volume24hUsd: nullableNumber })).nullable(),
  deviation: stableBlockSchema(deviationSchema).nullable(),
  spotBalances: stableBlockSchema(dailyHistorySchema),
  holders: stableBlockSchema(dailyHistorySchema),
  /** USDC: null, `topHoldersReason` says why. */
  topHolders: stableBlockSchema(topHoldersSchema).nullable(),
  topHoldersReason: z.string().nullable(),
  role: stableBlockSchema(
    roleSchema.extend({
      /** The HIP-3 DEXs whose collateral it is, the largest open interest first; null when they are not read. */
      dexs: z.array(hip3UseSchema.omit({ dexs: true }).extend({ dex: z.string(), name: z.string().nullable(), haltedMarkets: count })).nullable(),
    })
  ),
  /** USDC only. */
  reserveYield: stableBlockSchema(reserveYieldSchema).nullable(),
});
export type Stablecoin = z.infer<typeof stablecoinSchema>;
