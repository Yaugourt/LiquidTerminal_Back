import { z } from 'zod';
import { hourlyCoverageSchema, hourlyGapSchema } from './hourly';
import { marketRowSchema } from './market-rows';
import { closedSummarySchema, fillsBlockDataSchema, orderFlowWindowSchema, runningOrderSchema, runningSummarySchema } from './order-flow';
import { blockSchema } from './overview';
import { twapByStatusSchema, twapCoverageSchema } from './twap';

/**
 * What the market page of the Perpetuals section reads from the back, inside the standard `{ success: true, data }`
 * envelope. The page is NOT one assembled route: it reads the routes below, each with its own windows, ETag and
 * failure, so a slow history never delays the live figures and an hourly series keeps answering `304`.
 *
 * | Part of the page | Route |
 * |---|---|
 * | Now: the market's row and its rank, large trades, TWAPs, closed trades, the journal of changes | `GET /perps/market/:id?window=1h\|24h` (this file, `perpsMarketSchema`) |
 * | Price line | `GET /perps/price/history?market=&hours=24\|168\|720` (this file, `perpsPriceHistorySchema`) |
 * | Funding line | `GET /perps/funding/history?market=&days=7\|14\|30\|90` |
 * | Open interest line | `GET /perps/oi/history?market=&hours=24\|168\|720\|2160\|8760` |
 * | Liquidations of the market | `GET /perps/liquidations/market?market=&window=24h\|7d\|30d` |
 * | Cost history and depth over time | `GET /perps/liquidity/history?market=&hours=24\|168\|720` |
 * | Depth and order cost now | the market's row of `GET /perps/liquidity?scope=top\|all` |
 * | Top traders on the coin (native only) | `GET /perps/positioning/coin?market=&hours=24\|168\|720`, and the coin's row of `GET /perps/positioning` |
 * | Order book and tape | the live sockets, straight from the front |
 *
 * Same units as every Perpetuals route: money in dollars, changes and shares as fractions, `capUsedPct` in percent,
 * times in epoch milliseconds, absence is `null` and never 0. Every block is `{ status, readAt, source, reasons, data }`
 * (`overview.ts`): `data` is null exactly when `status` is `unavailable`.
 */

const count = z.number().int();
const nullableNumber = z.number().nullable();

/* ---- The windows ---- */

/** The windows of the large trades, which is what the ring holds (an hour and a day). The TWAP tally is always over 24 hours. */
export const marketWindowSchema = orderFlowWindowSchema;
export type MarketWindow = z.infer<typeof marketWindowSchema>;

/* ---- row: the market's row and where it stands ---- */

/** A rank among the markets of one DEX that have the figure; 1 is the largest. Null when the market has no figure. */
export const marketRankSchema = z.object({
  /** The perimeter the rank is counted in: `native`, or the HIP-3 DEX the market is listed on. */
  dex: z.string(),
  /** Tradable markets of that DEX. */
  markets: count,
  /** 24 h volume: the market's place, and how many markets of the DEX have a volume figure. A tie shares the better place. */
  volumeRank: count.nullable(),
  volumeRanked: count,
  /** The same for open interest. */
  oiRank: count.nullable(),
  oiRanked: count,
  /** The market's open interest over the whole DEX's. Null when either is. */
  oiShareOfDex: nullableNumber,
});
export type MarketRank = z.infer<typeof marketRankSchema>;

export const marketRowDataSchema = z.object({
  /** The row as `GET /perps/markets` has it. */
  row: marketRowSchema,
  rank: marketRankSchema,
  /** 24 h volume over open interest; null when either is, or the open interest is 0. */
  volumeOverOi: nullableNumber,
});
export type MarketRowData = z.infer<typeof marketRowDataSchema>;

/* ---- twaps: the market's TWAP orders ---- */

/**
 * The TWAPs of one market over the last 24 hours (never the window of the trades), tallied by status like the
 * Order flow tab's flow block, plus the orders running now valued at the market's mid. `coverage` is the TWAP source's:
 * when it was cut at its row cap the figures cover the newest hours only and the block is `partial`.
 */
export const marketTwapsDataSchema = z.object({
  coverage: twapCoverageSchema,
  /** TWAPs of this market started in the covered window, by status. */
  byStatus: twapByStatusSchema,
  started: count,
  /** TWAPs of this market refused at their start (an error with nothing executed), counted apart from `started`. */
  refused: count.default(0),
  /** Dollars those TWAPs executed. */
  executedUsd: z.number(),
  /** The finished and stopped ones: their orders, distinct wallets and dollars bought and sold. */
  flow: z.object({ orders: count, users: count, boughtUsd: z.number(), soldUsd: z.number(), netUsd: z.number() }),
  /** Running now (counting those that started before the window). */
  running: count,
  /** What is left of the running orders, valued as the Order flow tab's running block values them. */
  remaining: runningSummarySchema,
  /** The running orders of this market, the largest by what is left first, at most 50. */
  orders: z.array(runningOrderSchema),
  /** False when the source holds more running TWAPs than the view keeps: the list may lack some. */
  ordersComplete: z.boolean(),
  live: z.object({ connected: z.boolean(), sinceMs: z.number().int().nullable() }),
});
export type MarketTwapsData = z.infer<typeof marketTwapsDataSchema>;

/* ---- closed: the market's closed trades ---- */

/**
 * The completed-trades summary of one market over all time, as the Order flow tab's `closed` block has it for the
 * whole exchange (same fields, same units). The provider's summary carries the long and short counts and the total
 * result, not the number of winning trades: there is no winner share, and none is made up.
 */
export const marketClosedSummarySchema = closedSummarySchema.omit({ topCoins: true });
export type MarketClosedSummary = z.infer<typeof marketClosedSummarySchema>;

/** What the closed-trades loop keeps for one market. */
export const marketClosedCopySchema = z.object({
  market: z.string(),
  readAt: z.number().int(),
  summary: marketClosedSummarySchema,
});
export type MarketClosedCopy = z.infer<typeof marketClosedCopySchema>;

/** `window` says the summary is over all time: the loop reads each market once in two hours and keeps no day window. */
export const marketClosedDataSchema = z.object({ window: z.literal('all'), summary: marketClosedSummarySchema });
export type MarketClosedData = z.infer<typeof marketClosedDataSchema>;

/* ---- events: the journal of the changes a market went through ---- */

export const marketEventKindSchema = z.enum(['listed', 'delisted', 'leverage', 'cap_hit', 'cap_exit', 'isolated_only']);
export type MarketEventKind = z.infer<typeof marketEventKindSchema>;

/**
 * One change. `from` and `to` are the values before and after, as text: the maximum leverage (`20`, `10`), `true` or
 * `false` for isolated-only, the open interest in dollars when a cap was reached or left; null where the kind has none
 * (`listed` has no value before, `delisted` none after).
 */
export const marketEventSchema = z.object({
  /** The minute the change was seen in, epoch ms. */
  time: z.number().int(),
  kind: marketEventKindSchema,
  from: z.string().nullable(),
  to: z.string().nullable(),
});
export type MarketEvent = z.infer<typeof marketEventSchema>;

export const marketEventsDataSchema = z.object({
  /** The last events, newest first, at most 20. */
  rows: z.array(marketEventSchema),
  limit: count,
  /** When the journal began (epoch ms): a market with no event has had no change since then. Null while the tracker has not stored a first state. */
  since: z.number().int().nullable(),
});
export type MarketEventsData = z.infer<typeof marketEventsDataSchema>;

/** What the journal read keeps in Redis, so a request never reads the table twice inside the TTL. */
export const marketEventsCopySchema = z.object({
  computedAt: count,
  rows: z.array(marketEventSchema),
});
export type MarketEventsCopy = z.infer<typeof marketEventsCopySchema>;

/* ---- The answer of `GET /perps/market/:id` ---- */

export const perpsMarketSchema = z.object({
  /** When the backend built this answer (at most every 5 seconds). */
  updatedAt: count,
  /** The market as the market list spells it (`xyz:SOXL`), whatever case the request used. */
  market: z.string(),
  window: marketWindowSchema,
  row: blockSchema(marketRowDataSchema),
  /** The market's large trades of the window, folded as the Order flow tab folds them (`topCoins` holds this market alone). */
  trades: blockSchema(fillsBlockDataSchema),
  twaps: blockSchema(marketTwapsDataSchema),
  closed: blockSchema(marketClosedDataSchema),
  events: blockSchema(marketEventsDataSchema),
});
export type PerpsMarket = z.infer<typeof perpsMarketSchema>;

/* ---- The price line: `GET /perps/price/history` ---- */

export const priceHistoryHoursSchema = z.union([z.literal(24), z.literal(168), z.literal(720)]);
export type PriceHistoryHours = z.infer<typeof priceHistoryHoursSchema>;

/**
 * One market's mark price by the hour, as parallel arrays of the same length (one entry per hour, oldest first). It
 * is our own sample of the mark at the end of each hour (about `hh:55`, labelled by the hour), not a candle: there is
 * no open, high or low. An hour with no sample is `null`, never filled in. The window ends with the latest closed UTC hour.
 */
export const markPriceSeriesSchema = z.object({
  times: z.array(count),
  markPx: z.array(nullableNumber),
  /** Missing hours AFTER the first hour that has a price. The hours before it are not gaps: the table did not exist yet (`coverage.firstHourMs`). */
  gaps: z.array(hourlyGapSchema),
  coverage: hourlyCoverageSchema,
});
export type MarkPriceSeries = z.infer<typeof markPriceSeriesSchema>;

export const perpsPriceHistorySchema = z.object({
  updatedAt: count,
  /** The market as the market list spells it. */
  market: z.string(),
  hours: priceHistoryHoursSchema,
  series: blockSchema(markPriceSeriesSchema),
});
export type PerpsPriceHistory = z.infer<typeof perpsPriceHistorySchema>;

/** What the price read keeps in Redis: the series and the moment it was read. */
export const markPriceCopySchema = z.object({
  computedAt: count,
  /** Last hour of the window, epoch ms. */
  toHourMs: count,
  series: markPriceSeriesSchema,
});
export type MarkPriceCopy = z.infer<typeof markPriceCopySchema>;
