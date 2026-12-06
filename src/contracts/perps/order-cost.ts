import { z } from 'zod';

/**
 * The cost of a market order on the largest markets (the Overview's "market
 * order cost" panel), and the copy the scheduler keeps of it.
 *
 * Units: `costBps` and `spreadBps` are basis points (1 bp = 0.01 %) against the
 * mid price, a cost being the average of a buy and a sell of that size;
 * `measurablePct` is a percentage 0 to 100 (the data indexer's own unit): the
 * share of the minutes of the hour in which the recorded book was deep enough
 * to fill the order. Times are epoch milliseconds.
 */

/** The order sizes priced, in dollars. */
export const ORDER_COST_SIZES_USD = [10_000, 100_000, 1_000_000] as const;

const nullableNumber = z.number().nullable();

/** One figure per order size. */
export const perSizeSchema = z.object({ usd10k: nullableNumber, usd100k: nullableNumber, usd1m: nullableNumber });
export type PerSize = z.infer<typeof perSizeSchema>;

/**
 * One market's row.
 * - `source` `hypedexer`: the data indexer's recorded book, an hourly average of the minutes it was recorded
 *   (`hourStart`, `minutes` say which hour and how many minutes);
 * - `source` `hyperliquid`: one `l2Book` read when the indexer had none for the market (20 levels a side, so a
 *   large order may not fit: its cost is null); `hourStart` and `minutes` are null.
 */
export const orderCostRowSchema = z.object({
  /** Market id as in the rows of `/perps/markets`: "BTC", "xyz:XYZ100". */
  id: z.string(),
  /** The market's HIP-3 DEX; null for a native market. */
  dex: z.string().nullable(),
  source: z.enum(['hypedexer', 'hyperliquid']),
  hourStart: z.number().int().nullable(),
  minutes: z.number().int().nullable(),
  midPx: nullableNumber,
  spreadBps: nullableNumber,
  /** Null when the order is larger than the recorded book: not a cost of 0. */
  costBps: perSizeSchema,
  measurablePct: perSizeSchema,
  /** When this row's figures were read upstream. A market that could not be read keeps its last row with its own older time. */
  readAt: z.number().int(),
});
export type OrderCostRow = z.infer<typeof orderCostRowSchema>;

/** What the scheduler keeps: the rows, in the order of the markets wanted (largest volume first), and which markets were wanted. */
export const orderCostCopySchema = z.object({
  wanted: z.array(z.string()),
  rows: z.array(orderCostRowSchema),
});
export type OrderCostCopy = z.infer<typeof orderCostCopySchema>;

/** O7. */
export const orderCostBlockSchema = z.object({
  sizesUsd: z.tuple([z.literal(10_000), z.literal(100_000), z.literal(1_000_000)]),
  /** Largest 24 h volume first. */
  rows: z.array(orderCostRowSchema),
  /** The markets wanted that have no row (never read, or last read too long ago). */
  missing: z.array(z.string()),
  /** The row with the highest and the lowest cost of $1 M; null when no row has one. */
  mostExpensive: z.object({ id: z.string(), costBps: z.number() }).nullable(),
  cheapest: z.object({ id: z.string(), costBps: z.number() }).nullable(),
});
export type OrderCostBlock = z.infer<typeof orderCostBlockSchema>;
