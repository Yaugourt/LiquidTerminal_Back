import { z } from 'zod';
import { averageEntrySchema, otherTokensSchema } from './overview';
import { addressSchema, daySchema, hypeBlockSchema, hypePageSchema, nullableNumber } from './status';

/**
 * `GET /hype/buybacks`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`.
 *
 * A buyback is a buy of HYPE by the Assistance Fund on any HYPE spot pair. A day is a UTC day. Only days read WHOLE count
 * in a total, a mean or a median; every other day of the span is listed as missing.
 */

export const buybacksGlanceSchema = z.object({
  address: addressSchema,
  heldHype: z.number(),
  shareOfMaxSupply: nullableNumber,
  priceUsd: nullableNumber,
  valueUsd: nullableNumber,
  averageEntry: averageEntrySchema.nullable(),
  /** Value at the price less Hyperliquid's cost basis: a secondary, computed figure (no percentage). */
  unrealisedUsd: nullableNumber,
  otherTokens: otherTokensSchema.nullable(),
  /** Every day read whole since `from`; `daysRead` of `daysExpected`. Null when none was. */
  bought: z.object({ from: daySchema, to: daySchema, daysRead: z.number().int(), daysExpected: z.number().int(), usd: z.number(), hype: z.number(), averagePriceUsd: nullableNumber }).nullable(),
  /** The UTC day in progress, to its read time. */
  today: z.object({ day: daySchema, usd: z.number(), hype: z.number(), fills: z.number().int(), averagePriceUsd: nullableNumber, readAt: z.number().int(), lastFillAt: z.number().int().nullable() }).nullable(),
});

export const buybackDaySchema = z.object({
  day: daySchema,
  usd: z.number(),
  hype: z.number(),
  fills: z.number().int(),
  /** Dollars over HYPE. Null for a day with no buy. */
  averagePriceUsd: nullableNumber,
  firstFillAt: z.number().int().nullable(),
  lastFillAt: z.number().int().nullable(),
  /** `hyperliquid`: read by the daily job from the free API. `hypedexer`: read by the one-time history fill. */
  source: z.enum(['hyperliquid', 'hypedexer']),
  readAt: z.number().int(),
});

const dayAmount = z.object({ day: daySchema, usd: z.number(), hype: z.number() });
const dayPrice = z.object({ day: daySchema, usd: z.number() });

export const buybackWindowSchema = z.object({
  key: z.enum(['7d', '30d', 'all']),
  from: daySchema,
  to: daySchema,
  daysExpected: z.number().int(),
  daysRead: z.number().int(),
  totalUsd: z.number(),
  totalHype: z.number(),
  averagePriceUsd: nullableNumber,
  meanDayUsd: nullableNumber,
  /** The mean again without the largest day, to say how much one day weighs. */
  meanDayWithoutLargestUsd: nullableNumber,
  medianDayUsd: nullableNumber,
  meanDayHype: nullableNumber,
  medianDayHype: nullableNumber,
  largestDay: dayAmount.nullable(),
  lowestPriceDay: dayPrice.nullable(),
  highestPriceDay: dayPrice.nullable(),
});

export const buybackDaysSchema = z.object({
  /** Days read whole, oldest first. */
  days: z.array(buybackDaySchema),
  /** UTC days of [from, yesterday] not read whole, as ranges with the reason. Draw them as gaps, never as zeros. */
  missing: z.array(z.object({ from: daySchema, to: daySchema, days: z.number().int(), reason: z.string() })),
  /**
   * Days read whose executions carry no trade id, in part or in full (22 Mar to 25 May 2025 in the history): duplicates
   * could not be ruled out, so these sums are in NO total and the days are in `missing` too. If shown, show them apart,
   * labelled "not verified".
   */
  unverifiedDays: z.array(z.object({ day: daySchema, fills: z.number().int(), hype: z.number(), usd: z.number() })),
  /** The span the page speaks of: from the first day stored to yesterday. */
  coverage: z.object({ from: daySchema, to: daySchema, daysExpected: z.number().int(), daysRead: z.number().int() }),
  windows: z.array(buybackWindowSchema),
  /**
   * The one-time read of the days before the free API's reach. `off`: not switched on (the default). `running`: some of
   * its days are still to read. `done`: every day since `from` was tried.
   */
  history: z.object({ state: z.enum(['off', 'running', 'done']), from: daySchema }),
});

const dayShare = z.object({ day: daySchema, share: z.number() });

/**
 * What the fund bought over the HYPE traded on HYPE/USDC, by UTC day, over the last 90 days at most. The volume is the one of
 * the daily candle of HYPE/USDC, as Hyperliquid gives it: the perpetual and the other HYPE spot pairs are not in it, while a
 * buy counts on any HYPE spot pair. Both sides are in HYPE, so no price is used.
 */
export const buybacksShareOfVolumeSchema = z.object({
  pair: z.literal('HYPE/USDC'),
  from: daySchema,
  to: daySchema,
  /** Full UTC days where both sides are known, oldest first. */
  days: z.array(z.object({ day: daySchema, boughtHype: z.number(), volumeHype: z.number(), share: z.number() })),
  /** Days of [from, to] left out because the buys or the volume are not known. Draw them as gaps, never as zeros. */
  daysLeftOut: z.array(daySchema),
  /** All the days together: HYPE bought over HYPE traded. */
  totals: z.object({ days: z.number().int(), boughtHype: z.number(), volumeHype: z.number(), share: z.number() }),
  medianShare: z.number(),
  highest: dayShare,
  lowest: dayShare,
});

/** What the fund paid beside the prices of the day on HYPE/USDC, by UTC day read whole, oldest first. */
export const buybackPricesSchema = z.object({
  pair: z.literal('HYPE/USDC'),
  days: z.array(
    z.object({
      day: daySchema,
      boughtHype: z.number(),
      boughtUsd: z.number(),
      /** Dollars over HYPE of the day's buys, on any HYPE spot pair: it can fall just outside the range of this one. */
      averagePriceUsd: z.number(),
      highUsd: z.number(),
      lowUsd: z.number(),
      closeUsd: z.number(),
      /** Close of the day over the close of the day before, less one. Null without it. */
      change: nullableNumber,
    })
  ),
  /** Days with buys left out because the candle of the day is not known. */
  daysLeftOut: z.array(daySchema),
  /** Mean place of the average price between the day's lowest (0) and highest (1) price, each day counting once. Null when no day has a range. */
  meanPlaceInRange: nullableNumber,
});

export const buybackPaceSchema = z.object({
  windows: z.array(
    z.object({
      /** `24h`: the last 23 closed hours and the one in progress; `7d` and `30d`: 7 x 24 and 30 x 24 hours. */
      key: z.enum(['24h', '7d', '30d']),
      from: z.number().int(),
      /** Closed hours of the window inside days that were read, and those that were not. */
      closedHours: z.number().int(),
      hoursNotRead: z.number().int(),
      meanHourUsd: nullableNumber,
      busiestHour: z.object({ at: z.number().int(), usd: z.number(), hype: z.number(), fills: z.number().int() }).nullable(),
      /** Closed hours read with no execution: true zeros. */
      hoursWithoutBuy: z.number().int(),
    })
  ),
  /** Hours of the last 30 days, oldest first; an hour of a day that was not read is absent. The last one may be in progress. */
  hours: z.array(z.object({ at: z.number().int(), usd: z.number(), hype: z.number(), fills: z.number().int(), inProgress: z.boolean() })),
});

/**
 * What was bought beside what came in, day by day. No ratio: where the income goes is not published.
 * No day with both sides: the block is unavailable and `reasons` names the side that lacks them (`HYPE_INCOME_...` or `HYPE_FUND_...`).
 */
export const buybacksBesideIncomeSchema = z.object({
  /** UTC days where both sides are known whole, within the last 30 days of the income data, oldest first. */
  days: z.array(
    z.object({
      day: daySchema,
      boughtUsd: z.number(),
      measuredExcludingReserveUsd: z.number(),
      estimatedUsd: z.number(),
      reserveUsd: z.number(),
    })
  ),
  totals: z.object({ days: z.number().int(), boughtUsd: z.number(), incomeUsd: z.number(), incomeExcludingReserveUsd: z.number(), measuredUsd: z.number(), estimatedUsd: z.number(), reserveUsd: z.number() }),
  /** Days of that span left out because one side is not known. */
  daysLeftOut: z.array(daySchema),
});

export const buybackExecutionsSchema = z.object({
  /** Full days only; the running day is out. */
  windows: z.array(
    z.object({
      key: z.enum(['7d', '30d']),
      from: daySchema,
      to: daySchema,
      daysRead: z.number().int(),
      daysExpected: z.number().int(),
      fills: z.number().int(),
      medianSizeHype: nullableNumber,
      largest: z.object({ hype: z.number(), usd: z.number() }).nullable(),
      /** Between two executions in a row, in milliseconds; a gap is only counted across midnight when both days were read. */
      medianGapMs: nullableNumber,
      longestPauseMs: nullableNumber,
      sizeClasses: z.array(
        z.object({
          /** HYPE per execution: `lt1`, `1to10`, `10to50`, `50to100`, `gte100` (lower bound included). */
          key: z.enum(['lt1', '1to10', '10to50', '50to100', 'gte100']),
          fills: z.number().int(),
          hype: z.number(),
          shareOfHype: nullableNumber,
          averagePriceUsd: nullableNumber,
        })
      ),
    })
  ),
});

export const buybackLatestSchema = z.object({
  /** The last executions, newest first. */
  fills: z.array(z.object({ at: z.number().int(), hype: z.number(), priceUsd: z.number(), usd: z.number() })),
});

export const hypeBuybacksSchema = z.object({
  page: hypePageSchema,
  glance: hypeBlockSchema(buybacksGlanceSchema),
  days: hypeBlockSchema(buybackDaysSchema),
  shareOfVolume: hypeBlockSchema(buybacksShareOfVolumeSchema),
  pace: hypeBlockSchema(buybackPaceSchema),
  besideIncome: hypeBlockSchema(buybacksBesideIncomeSchema),
  executions: hypeBlockSchema(buybackExecutionsSchema),
  latest: hypeBlockSchema(buybackLatestSchema),
  prices: hypeBlockSchema(buybackPricesSchema),
});
export type HypeBuybacks = z.infer<typeof hypeBuybacksSchema>;
export type BuybacksGlance = z.infer<typeof buybacksGlanceSchema>;
export type BuybackDay = z.infer<typeof buybackDaySchema>;
export type BuybackDays = z.infer<typeof buybackDaysSchema>;
export type BuybackWindow = z.infer<typeof buybackWindowSchema>;
export type BuybacksShareOfVolume = z.infer<typeof buybacksShareOfVolumeSchema>;
export type BuybackPace = z.infer<typeof buybackPaceSchema>;
export type BuybacksBesideIncome = z.infer<typeof buybacksBesideIncomeSchema>;
export type BuybackExecutions = z.infer<typeof buybackExecutionsSchema>;
export type BuybackLatest = z.infer<typeof buybackLatestSchema>;
export type BuybackPrices = z.infer<typeof buybackPricesSchema>;
