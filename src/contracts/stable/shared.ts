import { z } from 'zod';
import { COUNTED_SYMBOLS, SUPPLY_SYMBOLS } from '../../constants/stable';
import { addressSchema, count, daySchema, nullableNumber, nullableReason, nullableTime } from './status';

/** The pieces more than one page of the Stablecoins section uses: the same figure has the same name and the same rule everywhere. */

export const countedSymbolSchema = z.enum(COUNTED_SYMBOLS);
export const supplySymbolSchema = z.enum(SUPPLY_SYMBOLS);

/* Dollars counted */

export const countedSchema = z.object({
  /** USDC reserve + real supply of each other counted stablecoin, one unit for one dollar. */
  totalUsd: z.number(),
  parts: z.array(
    z.object({
      symbol: countedSymbolSchema,
      /** `reserve`: the USDC held by the treasury and the linked contract on HyperEVM. `realSupply`: maximum less what never circulated. */
      basis: z.enum(['reserve', 'realSupply']),
      usd: z.number(),
      /** Of `totalUsd`. */
      shareOfTotal: nullableNumber,
      /** Proved by the ERC-20 balance of the system address. Null for USDC: that proof does not exist for it. */
      proved: z.boolean().nullable(),
    })
  ),
  /** All but USDC. */
  others: z.object({ usd: z.number(), shareOfTotal: nullableNumber }),
  stablecoins: z.object({ counted: count, listed: count, notCounted: count }),
});
export type Counted = z.infer<typeof countedSchema>;

/* The USDC reserve */

const accountAmount = z.object({ address: addressSchema, usd: z.number(), shareOfReserve: nullableNumber });
/**
 * "Outside spot": the reserve less the USDC of the spot balances. INFERRED (perps margin, vaults, HIP-3 and transit are not
 * told apart). Both amounts are of the same moment, and `reserveUsd` is the reserve of THAT moment, not the one of the panel.
 */
export const outsideSpotSchema = z.object({
  usd: z.number(),
  spotUsd: z.number(),
  reserveUsd: z.number(),
  spotReadAt: z.number().int(),
  reserveReadAt: z.number().int(),
  basis: z.literal('inferred'),
});
export type OutsideSpot = z.infer<typeof outsideSpotSchema>;
export const reserveSchema = z.object({
  usd: z.number(),
  treasury: accountAmount,
  /** ONE name on every page: "Linked contract". The Flows page meets the same address as a receiving account. */
  linkedContract: accountAmount,
  /** Treasury over linked contract. */
  ratio: nullableNumber,
  /** The USDC contract on HyperEVM: its supply, and how the reserve divides it. */
  erc20: z.object({ contract: addressSchema, supplyUsd: z.number(), reserveShareOfErc20: nullableNumber, outsideReserveUsd: z.number(), outsideReserveShareOfErc20: nullableNumber }),
  block: z.object({ number: count, at: z.number().int() }),
  /** Null: hide the panel, `outsideSpotReason` says why. */
  outsideSpot: outsideSpotSchema.nullable(),
  outsideSpotReason: nullableReason,
});
export type Reserve = z.infer<typeof reserveSchema>;

/* The real supply of USDT0 and USDE */

export const realSupplySchema = z.object({
  symbol: supplySymbolSchema,
  units: z.number(),
  /** Null with its reason when the declared maximum is a placeholder. */
  declaredMaximum: nullableNumber,
  declaredMaximumReason: nullableReason,
  /** The accounts taken off the maximum. Their amounts are placeholders (`STABLE_PLACEHOLDER_BALANCE`) and are not given. */
  takenOff: z.array(z.object({ address: addressSchema, role: z.enum(['systemAddress', 'genesisHolder']) })),
  proof: z.object({
    /** ERC-20 balance of the system address on HyperEVM: the other reading of the same supply. */
    onHyperEvmUnits: z.number(),
    differenceUnits: z.number(),
    toleranceUnits: z.number(),
    /** "matches" under half a cent, "matches within `withinUnits` units" up to the tolerance, "differs" over it. */
    result: z.enum(['matches', 'matchesWithin', 'differs']),
    withinUnits: count,
  }),
  erc20: z.object({
    contract: addressSchema,
    supplyUnits: z.number(),
    /** Not at the system address: free on HyperEVM. */
    freeUnits: z.number(),
    freeShareOfErc20: nullableNumber,
    systemShareOfErc20: nullableNumber,
  }),
});
export type RealSupplyFigures = z.infer<typeof realSupplySchema>;

/* Daily series */

const dayValue = z.object({ day: daySchema, value: z.number() });
export const seriesWindowSchema = z.object({
  /** First and last day with a reading inside the window; the last one is the running UTC day. */
  from: dayValue,
  to: dayValue,
  change: z.number(),
  changeShare: nullableNumber,
  /** The highest DAY of the window, at every screen width: never taken on weekly bars. */
  peak: dayValue,
  fromPeakShare: z.number(),
  daysWithoutReading: count,
});
export type SeriesWindow = z.infer<typeof seriesWindowSchema>;
export const dailyHistorySchema = z.object({
  /** UTC day of `values[0]`; then one value a day, null for a day without a reading (a gap, never bridged). */
  from: daySchema,
  values: z.array(nullableNumber),
  /** When the last value was read. */
  lastAt: z.number().int(),
  /** Against the last reading of the day before, at `at`: not 24 hours. */
  sincePreviousDay: z.object({ change: z.number(), changeShare: nullableNumber, at: z.number().int() }).nullable(),
  /** Null when the window holds under two readings. */
  windows: z.object({ d30: seriesWindowSchema.nullable(), d90: seriesWindowSchema.nullable(), y1: seriesWindowSchema.nullable(), all: seriesWindowSchema.nullable() }),
});
export type DailyHistory = z.infer<typeof dailyHistorySchema>;

/* Order books */

export const depthBandSchema = z.object({
  usd: z.number(),
  /** True: the 20 levels read stop inside the band, so this is a floor (write it with a "≥"). */
  floor: z.boolean(),
  /** `notDecided`: a floor under the requirement. */
  requirement: z.enum(['met', 'below', 'notDecided']),
});
export type DepthBand = z.infer<typeof depthBandSchema>;
const twoSides = z.object({ requiredUsd: z.number(), bid: depthBandSchema, ask: depthBandSchema });
export const orderCostSchema = z.object({ orderUsd: z.number(), bp: nullableNumber, reason: nullableReason });
export type OrderCost = z.infer<typeof orderCostSchema>;
export const bookFiguresSchema = z.object({
  coin: z.string(),
  /** Time of the book itself. */
  bookAt: z.number().int(),
  bid: nullableNumber,
  ask: nullableNumber,
  /** Null when bid and ask are 100 bp or more apart: write the bid and the ask. */
  mid: nullableNumber,
  midReason: nullableReason,
  /** Mid against $1. */
  gapBp: nullableNumber,
  spreadBp: nullableNumber,
  within20bp: twoSides,
  within100bp: twoSides,
  /** Cost of an order against the mid. */
  sell: z.array(orderCostSchema),
  buy: z.array(orderCostSchema),
  levels: z.object({ bids: count, asks: count }),
  /** Where the last level read sits against $1. */
  endsAtBp: z.object({ bid: nullableNumber, ask: nullableNumber }),
});
export type BookFigures = z.infer<typeof bookFiguresSchema>;

/* Deviation of the closes from $1 */

const deviationPoint = z.object({ at: z.number().int(), gapBp: z.number(), usd: z.number(), trades: count });
export const deviationWindowSchema = z.object({
  /** `from <= bucket < to`: starts at the window or at the first bucket with a trade, ends with the last bucket that is over. */
  from: z.number().int(),
  to: z.number().int(),
  slots: count,
  /** With a trade. A candle with 0 trades is not a traded bucket. */
  traded: count,
  /** With 3 trades and $1,000 at least: the ones judged. `slots = counted + notCounted`; `withoutTrade` is part of `notCounted`. */
  counted: count,
  notCounted: count,
  withoutTrade: count,
  /** Counted buckets whose close is more than 0.2 % and 1 % from $1. */
  beyond20bp: count,
  beyond100bp: count,
  largestCounted: deviationPoint.nullable(),
  largestAny: deviationPoint.nullable(),
  volumeUsd: z.number(),
  trades: count,
  /** Trades of a traded bucket. */
  medianTrades: nullableNumber,
});
export type DeviationWindow = z.infer<typeof deviationWindowSchema>;
/** `[bucket start, gap to $1 in bp, dollars traded, trades]`, oldest first; a missing bucket had no trade. */
export const deviationSeriesSchema = z.array(z.tuple([z.number().int(), z.number(), z.number(), count]));
export const HISTORY_RANGES = ['7d', '14d', '30d', '90d', 'all'] as const;
export const historyRangeSchema = z.enum(HISTORY_RANGES);
export type HistoryRange = z.infer<typeof historyRangeSchema>;
export const deviationSchema = z.object({
  symbol: supplySymbolSchema,
  countedFrom: z.object({ trades: count, usd: z.number() }),
  /** 7, 14, 30 and 90 days by the hour; `all` by the day. All five always given. */
  windows: z.object({
    '7d': deviationWindowSchema.nullable(),
    '14d': deviationWindowSchema.nullable(),
    '30d': deviationWindowSchema.nullable(),
    '90d': deviationWindowSchema.nullable(),
    /** Null while the daily candles are not read. */
    all: deviationWindowSchema.nullable(),
  }),
  /** The series of the range asked (`?history=`). */
  series: z.object({ range: historyRangeSchema, step: z.enum(['hour', 'day']), points: deviationSeriesSchema }),
});
export type Deviation = z.infer<typeof deviationSchema>;

/* The reserve yield */

const intervalSchema = z.object({ index: count, from: daySchema, to: daySchema });
export const paymentSchema = z.object({
  paidAt: z.number().int(),
  day: daySchema,
  usd: z.number(),
  /** The sender the ledger names: an address, without a label. */
  payer: addressSchema.nullable(),
  hash: z.string().nullable(),
  /** The interval the inferred rule gives this payment; null when none fits. */
  interval: intervalSchema.extend({ dueDay: daySchema }).nullable(),
  /** The transfer of the interest account to the Assistance Fund that followed; null when none was seen. */
  sentToFund: z.object({ at: z.number().int(), usd: z.number(), nextDay: z.boolean() }).nullable(),
  /** Received less sent: measured, no cause known. */
  keptUsd: nullableNumber,
});
export type Payment = z.infer<typeof paymentSchema>;
export const nextPaymentSchema = z.object({
  expectedDay: daySchema,
  /**
   * `expected`: the day is not over. `late`: it is over and no payment was seen: write "expected 1 Jan, not received yet",
   * never "expected, 4 days ago".
   */
  state: z.enum(['expected', 'late']),
  interval: intervalSchema,
  /**
   * The schedule is published nowhere we read: intervals of 30 dates counted from 27 Aug 2026 and paid 8 days after their
   * last date were INFERRED from the payments seen, the 27 Aug start included. Say so on the Screen as in the Report.
   */
  basis: z.literal('inferredFromPastPayments'),
  rule: z.object({ firstDate: daySchema, intervalDates: count, payoutLagDays: count }),
  paymentsOnExpectedDay: count,
  paymentsSeen: count,
});
export const reserveYieldSchema = z.object({
  /** Oldest first. Two sends of one UTC day are one payment. */
  payments: z.array(paymentSchema),
  paidInAllUsd: z.number(),
  sentToFundUsd: z.number(),
  sentNextDay: z.object({ count, of: count }),
  next: nextPaymentSchema,
});
export type ReserveYield = z.infer<typeof reserveYieldSchema>;

/* What each stablecoin is used for */

export const hip3UseSchema = z.object({
  dexs: count,
  markets: count,
  liveMarkets: count,
  volumeUsd: z.number(),
  openInterestUsd: z.number(),
});
export const roleSchema = z.object({
  symbol: countedSymbolSchema,
  /** Spot pairs priced in it, and those with a trade in 24 hours. */
  pairs: count,
  activePairs: count,
  volumeUsd: z.number(),
  /** Of the 24 h volume of every spot pair. */
  shareOfSpotVolume: nullableNumber,
  /** HIP-3 DEXs whose collateral it is; null when they are not read. */
  hip3: hip3UseSchema.nullable(),
  /** Payments of a reserve yield seen on its interest account; null when that ledger is not read. */
  reserveYieldPayments: count.nullable(),
});
export type Role = z.infer<typeof roleSchema>;

/* Holders */

export const topHoldersSchema = z.object({
  symbol: supplySymbolSchema,
  /** Accounts of the list that are not holders (system address, genesis holder): left out of the rows and of every share. */
  setAside: z.array(addressSchema),
  rows: z.array(
    z.object({
      address: addressSchema,
      units: z.number(),
      /** Of the rows shown, NOT of the supply or of all the holders. */
      shareOfRowsShown: nullableNumber,
    })
  ),
  rowsUnits: z.number(),
  /** What the rows shown hold together, out of the spot balances of the whole list. */
  rowsShareOfSpotBalances: nullableNumber,
  /** Addresses of the list, those set aside included. */
  holders: count,
});
export type TopHolders = z.infer<typeof topHoldersSchema>;

/* USDC credited to HyperCore */

export const flowWindowSchema = z.object({ from: z.number().int(), to: z.number().int(), hours: count });
export const creditedSchema = z.object({
  window: flowWindowSchema,
  usd: z.number(),
  credits: count,
});
export const notReadSchema = z.object({ withdrawals: z.string(), netFlow: z.string(), mintsAndBurns: z.string() });
export { nullableTime };
