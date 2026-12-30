import { z } from 'zod';
import { incomeDaySchema, incomeWindowSchema, originMetaSchema, reserveYieldSchema, stakingSchema } from './shared';
import { daySchema, hypeBlockSchema, hypePageSchema, nullableNumber } from './status';

/** `GET /hype/overview`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`. */

export const hypeGlanceSchema = z.object({
  /** Mark of the HYPE/USDC spot pair. */
  priceUsd: z.number(),
  change24h: nullableNumber,
  /** Mark x Hyperliquid's circulating supply. */
  marketCapUsd: z.number(),
  circulatingHype: z.number(),
  /** Mark x maximum supply. Null (block `partial`) without the token read. */
  fullyDilutedUsd: nullableNumber,
  maxSupplyHype: nullableNumber,
  totalSupplyHype: z.number(),
  spotVolume24h: z.object({
    /** Every live HYPE spot pair. */
    totalUsd: z.number(),
    usdcPairUsd: z.number(),
    usdcPairShare: nullableNumber,
    otherPairs: z.object({ count: z.number().int(), usd: z.number(), share: nullableNumber }),
  }),
  staked: z.object({ hype: z.number(), shareOfTotalSupply: nullableNumber }).nullable(),
});

export const hypePriceSchema = z.object({
  /** The last FULL UTC day; the running day is not drawn. */
  lastFullDay: daySchema,
  lastCloseUsd: z.number(),
  highestClose: z.object({ day: daySchema, usd: z.number() }),
  fromHighestClose: z.number(),
  /** Daily closes, columnar: every array has the length of `days`, oldest first. Null when a market has no candle that day. HYPE: HYPE/USDC spot; the others: perps. */
  closes: z.object({ days: z.array(daySchema), hype: z.array(nullableNumber), btc: z.array(nullableNumber), eth: z.array(nullableNumber), sol: z.array(nullableNumber) }),
  /**
   * The rest of the HYPE/USDC candle of the same `days`: highest and lowest price, and HYPE traded. Null for a day without
   * it. The volume is the one of this pair alone, not of the perpetual nor of the other HYPE pairs.
   */
  candles: z.object({ high: z.array(nullableNumber), low: z.array(nullableNumber), volumeHype: z.array(nullableNumber) }),
});

/** The six parts of the maximum supply; they add up to it (an address newly listed as non-circulating would show in the Supply walk as `otherNonCirculating`). */
export const hypeSupplyPartsSchema = z.object({
  maxSupplyHype: z.number(),
  parts: z.array(
    z.object({
      /**
       * `circulating`; `emissionsReserve` (future emissions); `nonCirculatingAddress` (0x43e9...a251); `heldByAssistanceFund`
       * (never "burned"); `burnAddresses` (0x0 and 0x...dead); `removedFromMaxSupply` (max less total supply).
       */
      key: z.enum(['circulating', 'emissionsReserve', 'nonCirculatingAddress', 'heldByAssistanceFund', 'burnAddresses', 'removedFromMaxSupply']),
      hype: z.number(),
      shareOfMax: z.number(),
    })
  ),
});

export const otherTokensSchema = z.object({
  /** Tokens with a balance, other than HYPE and USDC. None is named. */
  count: z.number().int(),
  /** Those with a mark against USDC, and their value at it (a thin market's mark is not a sale price). */
  valued: z.number().int(),
  valueUsd: z.number(),
  /** Of HYPE + USDC + the valued others. */
  shareOfValue: nullableNumber,
});

export const averageEntrySchema = z.object({
  usd: z.number(),
  /** Hyperliquid's own cost of the balance (`entryNtl`) over the balance. Label: "computed by Hyperliquid, not recomputed". */
  basis: z.literal('computedByHyperliquid'),
  costBasisUsd: z.number(),
});

/** One day of the fund as a bar. `state`: `running` is the UTC day in progress. */
export const fundBarSchema = z.object({
  day: daySchema,
  usd: z.number(),
  hype: z.number(),
  fills: z.number().int(),
  readAt: z.number().int(),
});

export const hypeFundSchema = z.object({
  heldHype: z.number(),
  shareOfMaxSupply: nullableNumber,
  valueUsd: nullableNumber,
  otherTokens: otherTokensSchema.nullable(),
  averageEntry: averageEntrySchema.nullable(),
  /** Buybacks of the last 30 UTC days. Null when no day was read. */
  buybacks: z
    .object({
      from: daySchema,
      to: daySchema,
      /** Mean of the days read whole, in dollars; the running day is out. */
      meanDayUsd: nullableNumber,
      daysRead: z.number().int(),
      daysExpected: z.number().int(),
      days: z.array(fundBarSchema),
      /** UTC days of the span without a whole reading: draw them as "not read", never as zero. */
      missingDays: z.array(daySchema),
      today: fundBarSchema.nullable(),
    })
    .nullable(),
});

export const hypeOverviewIncomeSchema = z.object({
  lastDay: daySchema,
  /** `lastFullDay`, `7d` and `30d`. */
  windows: z.array(incomeWindowSchema),
  /** The last 30 days of the data. */
  days: z.array(incomeDaySchema),
  origins: z.array(originMetaSchema),
});

export const hypeHoldersCountSchema = z.object({ holders: z.number().int(), heldHype: z.number() });

export const hypeOverviewSchema = z.object({
  page: hypePageSchema,
  glance: hypeBlockSchema(hypeGlanceSchema),
  price: hypeBlockSchema(hypePriceSchema),
  supplyParts: hypeBlockSchema(hypeSupplyPartsSchema),
  fund: hypeBlockSchema(hypeFundSchema),
  income: hypeBlockSchema(hypeOverviewIncomeSchema),
  staking: hypeBlockSchema(stakingSchema),
  holders: hypeBlockSchema(hypeHoldersCountSchema),
  reserveYield: hypeBlockSchema(reserveYieldSchema),
});
export type HypeOverview = z.infer<typeof hypeOverviewSchema>;
export type HypeGlance = z.infer<typeof hypeGlanceSchema>;
export type HypePrice = z.infer<typeof hypePriceSchema>;
export type HypeSupplyParts = z.infer<typeof hypeSupplyPartsSchema>;
export type HypeFund = z.infer<typeof hypeFundSchema>;
export type FundBar = z.infer<typeof fundBarSchema>;
export type OtherTokens = z.infer<typeof otherTokensSchema>;
export type AverageEntry = z.infer<typeof averageEntrySchema>;
export type HypeOverviewIncome = z.infer<typeof hypeOverviewIncomeSchema>;
