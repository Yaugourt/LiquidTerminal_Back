import { z } from 'zod';
import { addressSchema, nullableNumber, nullableTime } from './status';

/** The pieces more than one page of the Vaults section uses: the same figure has the same name and the same rule everywhere. */

export const vaultWindowSchema = z.enum(['day', 'week', 'month']);

/** One window (24 h, 7 d, 30 d, or since creation) of the series of a vault. `changeUsd` = net flow + gain. */
export const windowFiguresSchema = z.object({
  /** The first and the last point: Hyperliquid's points are not evenly spaced. */
  from: z.number().int(),
  to: z.number().int(),
  points: z.number().int(),
  startUsd: z.number(),
  endUsd: z.number(),
  changeUsd: z.number(),
  /** Deposits minus withdrawals. HLP: from its ledger; the other vaults: change of value less gain. Null since creation. */
  netFlowUsd: nullableNumber,
  netFlowReason: z.string().nullable(),
  gainUsd: z.number(),
  /** Time weighted over the points, deposits left out, for this window only. */
  return: nullableNumber,
  returnReason: z.string().nullable(),
});
export type WindowFigures = z.infer<typeof windowFiguresSchema>;

/** `[time, value, gain since the start of the window]`, oldest first. */
export const seriesSchema = z.array(z.tuple([z.number().int(), z.number(), z.number()]));
/** Null when the vault has no two points in that window. */
export const valueHistorySchema = z.object({
  valueUsd: z.number(),
  windows: z.object({ day: windowFiguresSchema.nullable(), week: windowFiguresSchema.nullable(), month: windowFiguresSchema.nullable(), allTime: windowFiguresSchema.nullable() }),
  series: z.object({ day: seriesSchema, week: seriesSchema, month: seriesSchema, allTime: seriesSchema }),
});
export type ValueHistory = z.infer<typeof valueHistorySchema>;

/** Falls of the cumulative gain, never of the value: a withdrawal is not a fall. A lower bound (`largestGapDays` between two points). */
export const drawdownSchema = z.object({
  largestFallUsd: z.number(),
  peakAt: nullableTime,
  troughAt: nullableTime,
  /** Where the gain stands today under its last peak. */
  nowUsd: z.number(),
  /** The largest fall in percent of the compounded index. Null exactly when `lostEverything` is set: print "Not measurable in percent". */
  fallShare: nullableNumber,
  sharePeakAt: nullableTime,
  shareTroughAt: nullableTime,
  /** The vault lost all the value it held: a percentage has no base after that. */
  lostEverything: z.object({ at: z.number().int(), heldUsd: z.number() }).nullable(),
  largestGapDays: z.number(),
  /** `[time, dollars under the last peak]`. */
  curve: z.array(z.tuple([z.number().int(), z.number()])),
});
export type DrawdownFigures = z.infer<typeof drawdownSchema>;

/**
 * Deposits and withdrawals of a window, event by event. Only the ledger rows about this very vault count; what its account
 * did in other vaults (HLP and its inner vaults) is in `leftOut` and in no figure.
 */
export const ledgerWindowSchema = z.object({
  /** `from < time <= to`: the bounds of the value series of the same window. */
  from: z.number().int(),
  to: z.number().int(),
  step: z.enum(['hour', 'day']),
  /** The first deposit of a creation is a deposit. */
  depositedUsd: z.number(),
  deposits: z.number().int(),
  /** What the depositors received; a distribution by the leader is one. */
  withdrawnUsd: z.number(),
  withdrawals: z.number().int(),
  netUsd: z.number(),
  /** UTC hours or days, none missing; the first and the last are partial. */
  buckets: z.array(z.object({ at: z.number().int(), depositedUsd: z.number(), withdrawnUsd: z.number(), deposits: z.number().int(), withdrawals: z.number().int() })),
  withdrawers: z.object({
    /** Distinct addresses that withdrew. */
    addresses: z.number().int(),
    /** Share of the withdrawn that the listed ones make. */
    topShare: nullableNumber,
    top: z.array(z.object({ address: addressSchema, usd: z.number(), share: z.number(), withdrawals: z.number().int() })),
  }),
  leftOut: z.object({ rows: z.number().int(), outUsd: z.number(), backUsd: z.number() }),
});
export type LedgerWindow = z.infer<typeof ledgerWindowSchema>;
/** Null when the vault has no value series in that window. */
export const ledgerWindowsSchema = z.object({ day: ledgerWindowSchema.nullable(), week: ledgerWindowSchema.nullable(), month: ledgerWindowSchema.nullable() });

/**
 * The depositors Hyperliquid lists, those with a balance only. It gives a list and no total: `complete` is true when the
 * listed balances add up to the value of the vault, so nobody is missing. When false print "partial list, total not read".
 */
export const depositorsSchema = z.object({
  /** Rows with a balance, the leader's included when `leaderIncluded`. */
  listed: z.number().int(),
  leaderIncluded: z.boolean(),
  complete: z.boolean(),
  /** The number of depositors: the source's own count when it gives one, else `listed` when the list is complete, else null. */
  total: z.number().int().nullable(),
  listedUsd: z.number(),
  /** Of the value of the vault. */
  listedShare: nullableNumber,
  topTenUsd: z.number(),
  /** Of the listed rows, since each one's entry. */
  gainSinceEntryUsd: z.number(),
  stillLocked: z.number().int(),
  rows: z.array(
    z.object({
      address: addressSchema,
      leader: z.boolean(),
      valueUsd: z.number(),
      share: nullableNumber,
      gainSinceEntryUsd: z.number(),
      days: z.number().int(),
      enteredAt: z.number().int(),
      lockedUntil: z.number().int(),
    })
  ),
});
export type Depositors = z.infer<typeof depositorsSchema>;

export const positionSchema = z.object({
  /** The account that holds it. */
  account: addressSchema,
  market: z.string(),
  side: z.enum(['long', 'short']),
  size: z.number(),
  valueUsd: z.number(),
  /** Of the value of that account, from the same answer. */
  shareOfAccount: nullableNumber,
  entryPrice: nullableNumber,
  unrealizedUsd: z.number(),
  leverage: z.number(),
  marginMode: z.enum(['cross', 'isolated']),
  marginUsedUsd: z.number(),
  /** Null: Hyperliquid gives none (cross margin, no price in reach). */
  liquidationPrice: nullableNumber,
});
export type Position = z.infer<typeof positionSchema>;
export const bookSchema = z.object({
  /** Perps account value of the accounts that hold a position: the base of `leverage` and `marginShare`. */
  accountValueUsd: z.number(),
  grossUsd: z.number(),
  longUsd: z.number(),
  shortUsd: z.number(),
  leverage: nullableNumber,
  marginUsedUsd: z.number(),
  marginShare: nullableNumber,
  /** False: no position has a liquidation price, fold the column. */
  anyLiquidationPrice: z.boolean(),
  total: z.number().int(),
  /** The largest first. `rows.length < total`: the rest is not sent. */
  rows: z.array(positionSchema),
});
export type Book = z.infer<typeof bookSchema>;
