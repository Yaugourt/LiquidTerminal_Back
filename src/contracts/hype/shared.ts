import { z } from 'zod';
import { daySchema, hypeSourceSchema, nullableDay, nullableNumber } from './status';

/*
 * The pieces more than one page of the HYPE section uses: income by origin, the reserve yield, staking. The same figure
 * has the same name, the same rule and the same value on every page.
 */

/**
 * The seven origins of the protocol's income:
 * - `perp`, `hip4`: MEASURED, as counted. `hip1` (spot auctions): MEASURED; sales in USDC as paid, sales in HYPE valued
 *   at the close of their UTC day. `reserve` (reserve yield paid on USDC): MEASURED, as paid, on the day it landed.
 * - `spot`: ESTIMATED, the protocol's share doubled (token deployers may keep up to half).
 * - `hip3` (HIP-3 auctions) and `priority` (burned priority fees): ESTIMATED, HYPE amounts valued at the close of each
 *   UTC day.
 */
export const INCOME_ORIGINS = ['perp', 'spot', 'hip1', 'hip3', 'hip4', 'priority', 'reserve'] as const;
export const incomeOriginSchema = z.enum(INCOME_ORIGINS);
export type IncomeOrigin = z.infer<typeof incomeOriginSchema>;

/** Dollars by origin; null before the origin's first known day or when it was not read (never 0). */
export const byOriginSchema = z.object({
  perp: nullableNumber,
  spot: nullableNumber,
  hip1: nullableNumber,
  hip3: nullableNumber,
  hip4: nullableNumber,
  priority: nullableNumber,
  reserve: nullableNumber,
});
export type ByOrigin = z.infer<typeof byOriginSchema>;

/** An amount of HYPE beside its dollars: `usd` = the sum over days of HYPE x that day's close. */
export const valuedHypeSchema = z.object({
  hype: z.number(),
  usd: nullableNumber,
  /**
   * `dayClose`: each amount at the close of its own UTC day. `valuedFrom` and `valuedTo` are the first and last closes
   * used (the same day for one day): print "valued at the close of <day>" or "at each day's close, <from> to <to>".
   */
  valuation: z.literal('dayClose'),
  valuedFrom: nullableDay,
  valuedTo: nullableDay,
});
export type ValuedHype = z.infer<typeof valuedHypeSchema>;

export const originMetaSchema = z.object({
  origin: incomeOriginSchema,
  family: z.enum(['fees', 'auctions', 'priority', 'reserve']),
  basis: z.enum(['measured', 'estimated']),
  /** How dollars are made: `counted` or `paid` as is, `doubledShare` (spot), `dayClose` (HYPE at the close of its day), `paidAndDayClose` (spot auctions). */
  rule: z.enum(['counted', 'paid', 'doubledShare', 'dayClose', 'paidAndDayClose']),
  /** `not_read`: no reading at all. `behind`: its feed stops before the last day of the data. */
  state: z.enum(['ok', 'stale', 'behind', 'not_read']),
  source: hypeSourceSchema,
  readAt: z.number().int().nullable(),
  /** The first and last UTC days the origin is known for. */
  firstDay: nullableDay,
  lastDay: nullableDay,
});
export type OriginMeta = z.infer<typeof originMetaSchema>;

/** Sums of a set of days. `total` contains the reserve payments, `totalExcludingReserve` does not: always name which. */
export const incomeTotalsSchema = z.object({
  measuredUsd: z.number(),
  measuredExcludingReserveUsd: z.number(),
  estimatedUsd: z.number(),
  reserveUsd: z.number(),
  totalUsd: z.number(),
  totalExcludingReserveUsd: z.number(),
});
export type IncomeTotals = z.infer<typeof incomeTotalsSchema>;

/** `lastFullDay` is the last UTC day of the data, not yesterday when the data is behind. `52w` is 364 days. */
export const incomeWindowKeySchema = z.enum(['lastFullDay', '7d', '30d', '52w', 'all']);
export type IncomeWindowKey = z.infer<typeof incomeWindowKeySchema>;

export const incomeWindowSchema = incomeTotalsSchema.extend({
  key: incomeWindowKeySchema,
  from: daySchema,
  to: daySchema,
  /**
   * UTC days in the window, and those with every origin known. The days before the fee counter's first one (perps and
   * spot, 18 Nov 2024) hold spot auctions only: they are in the sums, never in a mean.
   */
  days: z.number().int(),
  completeDays: z.number().int(),
  /** Means over the complete days only, with and without the reserve payments. Null without a complete day. */
  perDayUsd: nullableNumber,
  perDayExcludingReserveUsd: nullableNumber,
  byOrigin: byOriginSchema,
  /** The HYPE behind the origins paid in HYPE, with the days of the closes used. Null when the origin has none in the window. */
  hypeAmounts: z.object({ hip1: valuedHypeSchema.nullable(), hip3: valuedHypeSchema.nullable(), priority: valuedHypeSchema.nullable() }),
});
export type IncomeWindow = z.infer<typeof incomeWindowSchema>;

export const incomeDaySchema = incomeTotalsSchema.extend({
  day: daySchema,
  byOrigin: byOriginSchema,
  /** HYPE amounts of the day, valued at `closeUsd`, the HYPE/USDC close of this same UTC day. */
  hype: z.object({ hip1: nullableNumber, hip3: nullableNumber, priority: nullableNumber }),
  closeUsd: nullableNumber,
  /** Origins without a figure though they were running, or may have been: the totals of the day lack them. */
  missing: z.array(incomeOriginSchema),
});
export type IncomeDay = z.infer<typeof incomeDaySchema>;

/** The reserve yield paid on USDC to the protocol, from the ledger of the USDC interest account. */
export const reserveYieldSchema = z.object({
  payments: z.array(
    z.object({
      paidAt: z.number().int(),
      day: daySchema,
      usd: z.number(),
      /** The interval the schedule rule gives this payment (first and last of its 30 dates); null when no interval matches. */
      interval: z.object({ index: z.number().int(), from: daySchema, to: daySchema, dueDay: daySchema }).nullable(),
      /** The transfer of the interest account to the Assistance Fund that followed; null when none was seen. A fact, no cause. */
      sentToFund: z.object({ at: z.number().int(), usd: z.number() }).nullable(),
    })
  ),
  paidInAllUsd: z.number(),
  /** Payments followed by a transfer to the fund on the next UTC day, out of all payments. */
  sentNextDay: z.object({ count: z.number().int(), of: z.number().int() }),
  daysSinceLast: z.number().int().nullable(),
  /**
   * The next payment. NOT published anywhere: `basis` is always `inferredFromPastPayments`. The rule (30-date intervals
   * counted from 27 Aug 2026, paid 8 days after they end) was drawn from the payments seen; `paymentsMatchingRule` of
   * `paymentsSeen` landed on the day it gives. Label it "expected, inferred from past payments".
   */
  next: z.object({
    expectedDay: daySchema,
    basis: z.literal('inferredFromPastPayments'),
    interval: z.object({ index: z.number().int(), from: daySchema, to: daySchema }),
    /** True when the expected day is over and no payment was seen. */
    overdue: z.boolean(),
    paymentsMatchingRule: z.number().int(),
    paymentsSeen: z.number().int(),
    rule: z.object({ firstDate: daySchema, intervalDates: z.number().int(), payoutLagDays: z.number().int() }),
  }),
});
export type ReserveYield = z.infer<typeof reserveYieldSchema>;

export const stakingSchema = z.object({
  /** Stake of every validator, active or not. */
  stakedHype: z.number(),
  /** Share of the TOTAL supply (never of the circulating one: staked HYPE includes HYPE that does not circulate). Null without the total supply. */
  shareOfTotalSupply: nullableNumber,
  validators: z.object({ active: z.number().int(), jailed: z.number().int(), inactive: z.number().int(), total: z.number().int() }),
  /** Yearly reward, a fraction: `predictedApr` (day) of the active validators weighted by their stake. An ESTIMATE of Hyperliquid's, before commission. */
  rewardYearEstimate: nullableNumber,
  /** The five largest active stakes over the active stake. */
  top5ShareOfActiveStake: nullableNumber,
});
export type Staking = z.infer<typeof stakingSchema>;
