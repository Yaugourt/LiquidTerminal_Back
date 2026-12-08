import { z } from 'zod';
import { blockSchema } from './overview';
import { twapFlowBlockSchema } from './twap';

/**
 * What `GET /perps/order-flow` answers inside the standard `{ success: true, data }` envelope: the figures of the
 * Order flow tab of the Perpetuals section, one block per panel (the same block shape as every Perpetuals route:
 * `status`, `readAt`, `source`, `reasons`, `data`, null exactly when `unavailable`).
 *
 * Perpetual markets only (native and HIP-3, never spot or HIP-4). Money is dollars, times are epoch
 * milliseconds, shares are fractions, absence is `null` and never 0.
 *
 * A TRADE is one trade id of the exchange: it has two fills, a buy and a sell, and is counted once, at the size of
 * one fill (the two fills of a trade have the same size). A trade is "large" at one fill of $100,000 or more.
 */

const count = z.number().int();
const nullableNumber = z.number().nullable();

/* ---- The windows and the classes ---- */

export const orderFlowWindowSchema = z.enum(['1h', '24h']);
export type OrderFlowWindow = z.infer<typeof orderFlowWindowSchema>;

/** The size classes of a trade, in dollars. A trade of $1,000,000 is in all three. */
export const fillFloorSchema = z.union([z.literal(100_000), z.literal(500_000), z.literal(1_000_000)]);
export type FillFloor = z.infer<typeof fillFloorSchema>;

/** `B` is a buy, `A` a sell (Hyperliquid's sides). */
export const tradeSideSchema = z.enum(['B', 'A']);
export type TradeSide = z.infer<typeof tradeSideSchema>;

/* ---- What the ring keeps and what its Redis copy holds ---- */

/**
 * One large trade as the ring holds it. `takerSide` is the side of the fill that took liquidity (null when not
 * known: the socket's fill may carry no `crossed`, and a page of the REST list may have lost one of the two fills);
 * `liquidation` is null when not known (the socket's fill carries no liquidation marker; the REST list does).
 * `buyer` and `seller` are the wallets of the two fills, whichever of them is the taker.
 */
export const largeTradeSchema = z.object({
  tid: z.number(),
  time: z.number().int(),
  coin: z.string(),
  notionalUsd: z.number(),
  px: z.number(),
  takerSide: tradeSideSchema.nullable(),
  /** Where `takerSide` comes from: the fill's own `crossed` flag (`flag`), or the fee of the two fills of a trade read from the REST list (`fee`: the higher rate is the taker's, an inference). Null with no side. */
  takerBasis: z.enum(['flag', 'fee']).nullable(),
  liquidation: z.boolean().nullable(),
  /** The direction of the taker's fill ("Open Long", "Close Short", ...); null when not known. */
  dir: z.string().nullable(),
  buyer: z.string().nullable(),
  seller: z.string().nullable(),
});
export type LargeTrade = z.infer<typeof largeTradeSchema>;

/**
 * The copy of the large classes (trades of $500,000 and more) kept in Redis, so a restart or a deploy does not
 * lose what happened before the gap-fill's reach. `sinceMs` is the start of the span the copy holds in full
 * (null: no span), `savedAt` the time it was written.
 */
export const fillsCopySchema = z.object({
  savedAt: z.number().int(),
  sinceMs: z.number().int().nullable(),
  trades: z.array(largeTradeSchema),
});
export type FillsCopy = z.infer<typeof fillsCopySchema>;

/* ---- The fills block ---- */

/** A count and the dollars it stands for. */
export const tradeTotalSchema = z.object({ count, usd: z.number() });
export type TradeTotal = z.infer<typeof tradeTotalSchema>;

/**
 * The trades of one size class and window, in groups that add up to the whole (a trade is in exactly one):
 * `liquidation`; else `takerBuy` (the taker bought: the market was lifted) or `takerSell`; else `unclassified`
 * (the taker is not known). `liquidationUnknown` is not a group: it counts the trades whose liquidation flag is
 * not known, which sit in the other groups (they may include liquidations).
 */
export const fillClassSchema = z.object({
  floorUsd: fillFloorSchema,
  count,
  volumeUsd: z.number(),
  takerBuy: tradeTotalSchema,
  takerSell: tradeTotalSchema,
  liquidation: tradeTotalSchema,
  unclassified: tradeTotalSchema,
  liquidationUnknown: tradeTotalSchema,
  /** takerBuy.count over takerBuy.count + takerSell.count; null when neither has a trade. */
  takerBuyShare: nullableNumber,
  largest: largeTradeSchema.nullable(),
  /** Time of the oldest and the newest trade of the class in the window; null without a trade. */
  firstMs: z.number().int().nullable(),
  lastMs: z.number().int().nullable(),
  /** The markets with the most dollars, at most 10. */
  topCoins: z.array(
    z.object({
      coin: z.string(),
      count,
      volumeUsd: z.number(),
      takerBuyUsd: z.number(),
      takerSellUsd: z.number(),
    })
  ),
  /** The newest trades of the class, newest first, at most 50. */
  newest: z.array(largeTradeSchema),
});
export type FillClass = z.infer<typeof fillClassSchema>;

/** How much of a classification the rows of the window have: `known` for all of them, `partial`, `unavailable` for none. */
export const classificationStateSchema = z.enum(['known', 'partial', 'unavailable']);
export type ClassificationState = z.infer<typeof classificationStateSchema>;

export const fillsCoverageSchema = z.object({
  /** The window the figures were asked for (ms) and its start. */
  windowMs: z.number().int(),
  windowFromMs: z.number().int(),
  /** The start of what the ring holds in full for the smallest class, never before `windowFromMs`. */
  fromMs: z.number().int(),
  /** Now while the feed is connected; the moment it went down otherwise. */
  toMs: z.number().int(),
  /** False when the ring does not hold the whole window yet (`fromMs` is after its start), for any class. */
  complete: z.boolean(),
  /** The same two figures per class: the large classes reach further back after a restart (their Redis copy and a longer gap-fill). */
  classes: z.array(z.object({ floorUsd: fillFloorSchema, fromMs: z.number().int(), complete: z.boolean() })),
  /** Whether the live feed is connected now. */
  connected: z.boolean(),
  /** What the ring holds: trades in all, the cap, and whether the cap (not the clock) dropped older ones. */
  ring: z.object({ trades: count, rowCap: count, capped: z.boolean(), oldestMs: z.number().int().nullable() }),
  /** Whether each trade says who took the liquidity, and whether it says it was a liquidation, for the trades of this window. */
  classification: z.object({
    taker: classificationStateSchema,
    liquidation: classificationStateSchema,
    trades: count,
    takerKnown: count,
    /** Of `takerKnown`, the trades whose taker was inferred from fees rather than read from a flag. */
    takerInferred: count,
    liquidationKnown: count,
  }),
});
export type FillsCoverage = z.infer<typeof fillsCoverageSchema>;

export const fillsBlockDataSchema = z.object({
  window: orderFlowWindowSchema,
  classes: z.array(fillClassSchema),
  coverage: fillsCoverageSchema,
});
export type FillsBlockData = z.infer<typeof fillsBlockDataSchema>;

/* ---- The running TWAP orders ---- */

/** How an executed amount was obtained: counted from the live feed, or estimated from the time elapsed. */
export const executedBasisSchema = z.enum(['live', 'estimate']);

export const runningOrderSchema = z.object({
  twapId: count,
  user: z.string(),
  market: z.string(),
  isPerp: z.boolean(),
  side: tradeSideSchema,
  startedMs: z.number().int(),
  endsMs: z.number().int(),
  /** The order's size in the base asset and in dollars at the market's mid (null without a mid). */
  sz: z.number(),
  totalUsd: nullableNumber,
  executedSz: z.number(),
  /** The dollars executed: the real notional when `basis` is `live` (slices at their own prices), sz x mid when estimated. */
  executedUsd: nullableNumber,
  /** What is left at the mid; null without a mid. */
  remainingUsd: nullableNumber,
  /** Executed over total, 0 to 1. */
  pctDone: z.number(),
  /** The executed amount covers the whole order (tracked since its start, or read once its start was missed). False for an estimate and for an order the feed saw only in part. */
  exact: z.boolean(),
  basis: executedBasisSchema,
  midPx: nullableNumber,
});
export type RunningOrder = z.infer<typeof runningOrderSchema>;

/** The running orders of one kind (perpetual or spot), all of them, not only the ones listed. */
export const runningSummarySchema = z.object({
  orders: count,
  buys: count,
  sells: count,
  /** Dollars left to execute at the mids, over the orders that have one. */
  remainingUsd: z.number(),
  buyRemainingUsd: z.number(),
  sellRemainingUsd: z.number(),
  /** Orders with no mid (spot pairs, a market not in the snapshot): left out of the dollar figures. */
  withoutMid: count,
  /** Orders whose executed amount is exact. */
  exact: count,
});
export type RunningSummary = z.infer<typeof runningSummarySchema>;

export const runningBlockDataSchema = z.object({
  perp: runningSummarySchema,
  spot: runningSummarySchema,
  /** The largest running orders by what is left, at most 50; orders with no mid come after the others. */
  orders: z.array(runningOrderSchema),
  /** False when the source holds more running orders than the view keeps. */
  complete: z.boolean(),
  live: z.object({ connected: z.boolean(), sinceMs: z.number().int().nullable() }),
});
export type RunningBlockData = z.infer<typeof runningBlockDataSchema>;

/* ---- Closed trades and daily result (the two slow reads) ---- */

/** The completed-trades summary of one window, as the provider gives it, with the share of long trades computed. */
export const closedSummarySchema = z.object({
  totalTrades: count,
  totalPnlUsd: z.number(),
  totalFeesUsd: z.number(),
  totalVolumeUsd: z.number(),
  /** The provider's average result in percent; its base is not documented, so it is only passed on. */
  avgPnlPct: nullableNumber,
  /** Null when the provider's figure is not a duration of a closed trade (over a year). */
  avgDurationS: nullableNumber,
  long: z.object({ count, pnlUsd: z.number() }),
  short: z.object({ count, pnlUsd: z.number() }),
  /** Long trades over all trades; null without a trade. */
  longShare: nullableNumber,
  topCoins: z.array(z.object({ coin: z.string(), trades: count, pnlUsd: z.number(), volumeUsd: z.number() })),
});
export type ClosedSummary = z.infer<typeof closedSummarySchema>;

/** What the closed-trades loop keeps: each window with the time it was read, null when never read. */
export const closedCopySchema = z.object({
  readAt: z.number().int(),
  windows: z.object({
    '24h': z.object({ readAt: z.number().int(), summary: closedSummarySchema }).nullable(),
    all: z.object({ readAt: z.number().int(), summary: closedSummarySchema }).nullable(),
  }),
});
export type ClosedCopy = z.infer<typeof closedCopySchema>;

export const closedBlockDataSchema = z.object({
  '24h': closedSummarySchema.nullable(),
  all: closedSummarySchema.nullable(),
});
export type ClosedBlockData = z.infer<typeof closedBlockDataSchema>;

/** The realized result of one UTC day over every perpetual market. */
export const pnlDaySchema = z.object({ date: z.string(), pnlUsd: z.number(), markets: count, partial: z.boolean() });

/** What the daily-result loop keeps: the days and the 10-day total of each market. */
export const pnlCopySchema = z.object({
  readAt: z.number().int(),
  rows: count,
  days: z.array(pnlDaySchema),
  coins: z.array(z.object({ coin: z.string(), pnlUsd: z.number() })),
});
export type PnlCopy = z.infer<typeof pnlCopySchema>;

export const pnlBlockDataSchema = z.object({
  days: z.array(pnlDaySchema),
  /** The complete days only (the day in progress is left out): the best and the worst, null with none. */
  best: pnlDaySchema.nullable(),
  worst: pnlDaySchema.nullable(),
  /** The 10-day result of the markets that gained most and lost most, 6 each. */
  topGainers: z.array(z.object({ coin: z.string(), pnlUsd: z.number() })),
  topLosers: z.array(z.object({ coin: z.string(), pnlUsd: z.number() })),
  markets: count,
  marketsInGain: count,
  totalPnlUsd: z.number(),
});
export type PnlBlockData = z.infer<typeof pnlBlockDataSchema>;

/* ---- The answer ---- */

export const perpsOrderFlowSchema = z.object({
  /** When the answer was built (it is rebuilt at most every 5 seconds). */
  updatedAt: z.number().int(),
  window: orderFlowWindowSchema,
  /** The TWAP orders of the last 24 hours by status and the flow of the finished ones. Always 24 hours, whatever the window. */
  twap: blockSchema(twapFlowBlockSchema),
  running: blockSchema(runningBlockDataSchema),
  fills: blockSchema(fillsBlockDataSchema),
  closed: blockSchema(closedBlockDataSchema),
  pnl: blockSchema(pnlBlockDataSchema),
});
export type PerpsOrderFlow = z.infer<typeof perpsOrderFlowSchema>;
