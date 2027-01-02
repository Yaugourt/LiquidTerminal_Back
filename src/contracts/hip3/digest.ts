import { z } from 'zod';
import { weightedStatsSchema } from '../perps/market-rows';

/**
 * Contract of the HIP-3 digest: what the section knows of each DEX at one moment, worked out once from the
 * Perpetuals market snapshot (`src/services/hip3/hip3.digest.ts`). Every route of the section is a view of it.
 * The Zod schemas are the source of truth, the types are inferred from them.
 *
 * Units are those of `contracts/perps/market-rows.ts`: dollars for money, fractions for shares (0.978 is 97.8 %),
 * basis points for the oracle gap, epoch milliseconds for times. Absence is `null`, never 0; a true zero stays 0.
 * In particular a halted DEX or market has volume, open interest, fees and trades of 0 as a FACT (it cannot
 * trade), while a figure that was not read is `null`: the page tells "halted, so nothing" from "not read".
 */

const nullableNumber = z.number().nullable();
const count = z.number().int();

/**
 * How far the mark of the live markets of a group sits from their oracle price, in basis points
 * (`(mark - oracle) / oracle x 10,000`, Hyperliquid's own `premium` is not used). The figures are over
 * `compared` markets, the ones that have both prices; `weighted.n` is the part of those that also have an open
 * interest to weigh by.
 */
export const hip3GapStatsSchema = z.object({
  /** Live markets of the group. */
  markets: count,
  /** Of them, the markets with a mark and an oracle price (the figures below are over these). */
  compared: count,
  /** Of the compared, the markets whose row came from the data indexer's last tour instead of Hyperliquid's live frame. */
  staleRows: count,
  /** Plain median of the absolute gap over the compared markets; null when there is none. */
  medianBp: nullableNumber,
  /** The absolute gap weighted by open interest in dollars, with the leave-one-out test that decides whether the average or the weighted median leads (`head`). `n` is the markets that entered it. */
  weighted: weightedStatsSchema,
  /** The compared market with the widest gap, signed (its mark above its oracle is positive). Ties go to the larger open interest, then the id. */
  widest: z.object({ market: z.string(), gapBp: z.number(), oiUsd: nullableNumber }).nullable(),
  /** Compared markets whose absolute gap is above the threshold, and their open interest added up. */
  over: z.object({ count, oiUsd: z.number() }),
  /** The compared market with the most open interest and its share of the group's open interest (over the markets that have one). */
  largestOi: z.object({ market: z.string(), share: z.number() }).nullable(),
});
export type Hip3GapStats = z.infer<typeof hip3GapStatsSchema>;

/** The data indexer's fees and trades over the markets it describes, and the volume of those same markets. */
export const hip3FeesSchema = z.object({
  /** Fees of the last 24 hours, dollars; null when no market has the figure. */
  usd: nullableNumber,
  trades: nullableNumber,
  /** Markets the figures cover: live markets with a provider row, and every halted market (0 as a fact). Fewer than the listed markets means some live market has no row. */
  markets: count,
  /** The data indexer's own 24 h volume of those markets: the divisor of `rateBp`, never Hyperliquid's volume of another second. */
  providerVolumeUsd: nullableNumber,
  /** Fees over that volume, in basis points; null when the volume is 0 or unknown. */
  rateBp: nullableNumber,
});
export type Hip3Fees = z.infer<typeof hip3FeesSchema>;

/** A DEX's collateral: the spot token its margin is held in. */
export const hip3CollateralSchema = z.object({
  /** Spot token index (`allPerpMetas[slot].collateralToken`). */
  tokenId: count,
  /** The token's name from the spot token table; null when that table has no such token (reason `HIP3_COLLATERAL_NAME_UNKNOWN`), and always null for the retired stablecoin (`RETIRED_STABLECOIN_INDEX`, no reason). */
  symbol: z.string().nullable(),
});
export type Hip3Collateral = z.infer<typeof hip3CollateralSchema>;

/** One DEX. */
export const hip3DexDigestSchema = z.object({
  /** The code Hyperliquid prefixes its markets with (`xyz`). */
  dex: z.string(),
  /** Full name from `perpDexs`; null when the caps copy is missing or does not list the DEX. */
  fullName: z.string().nullable(),
  /** `halted` when the DEX has no tradable market (a fact), `active` otherwise. */
  status: z.enum(['active', 'halted']),
  /** Null without the `allPerpMetas` copy. */
  collateral: hip3CollateralSchema.nullable(),
  markets: z.object({ listed: count, live: count, halted: count }),
  /** Sum of the live markets' 24 h volume; 0 for a halted DEX. */
  volumeUsd: nullableNumber,
  /** Open interest in dollars (base units x mark); 0 for a halted DEX. */
  oiUsd: nullableNumber,
  /** Share of the HIP-3 volume and open interest (0 for a halted DEX); null when the HIP-3 total is 0 or unknown. */
  volumeShare: nullableNumber,
  oiShare: nullableNumber,
  /** Rank among the active DEX, 1 is the largest; null for a halted DEX. Ties go to the DEX code in alphabetical order. */
  volumeRank: count.nullable(),
  oiRank: count.nullable(),
  fees: hip3FeesSchema,
  /**
   * Live markets in growth mode (Hyperliquid's lower-fee regime of a new market), the others, and those the
   * `allPerpMetas` copy does not list (`unknown`). `share` is growth over growth + standard. `basis` is `live`, or
   * `listed` for a DEX with nothing live (all its listed markets are counted). A market with no `growthMode`
   * is standard: that is read from the recorded answer, not from a document. Null without the copy.
   */
  growth: z.object({ growth: count, standard: count, unknown: count, share: nullableNumber, basis: z.enum(['live', 'listed']) }).nullable(),
  /** Lowest and highest fee scale over the listed markets, and how many live markets sit at 1.0. Null without the copy. */
  feeScale: z.object({ min: nullableNumber, max: nullableNumber, atOne: count }).nullable(),
  gap: hip3GapStatsSchema,
});
export type Hip3DexDigest = z.infer<typeof hip3DexDigestSchema>;

/** The HIP-3 side as a whole, next to the native markets. */
export const hip3TotalsSchema = z.object({
  dexes: z.object({ active: count, halted: count }),
  /** `listed` is every market the DEX list holds; `halted` is every halted market, those of live DEX included (a DEX need not be halted to have halted markets). */
  markets: z.object({ listed: count, live: count, halted: count }),
  volumeUsd: nullableNumber,
  oiUsd: nullableNumber,
  /** The native perpetuals of the same snapshot; every part is null without the native copy. */
  native: z.object({ volumeUsd: nullableNumber, oiUsd: nullableNumber, marketsLive: count.nullable() }),
  /** HIP-3 part of all perpetuals, fractions. Null without both sources: a share against nothing would be made up. */
  volumeShare: nullableNumber,
  oiShare: nullableNumber,
  fees: hip3FeesSchema,
});
export type Hip3Totals = z.infer<typeof hip3TotalsSchema>;

export const hip3DigestSchema = z.object({
  /** Every DEX of the universe: the active ones first, the largest volume first, then the halted ones by code. */
  dexes: z.array(hip3DexDigestSchema),
  totals: hip3TotalsSchema,
  /** The gap over every live HIP-3 market. */
  gap: hip3GapStatsSchema,
});
export type Hip3Digest = z.infer<typeof hip3DigestSchema>;
