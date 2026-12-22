import { z } from 'zod';
import { hip4OverviewMarketSchema } from './overview';
import { HIP4_REASON } from './status';

/**
 * The price a page shows for a market: the implied probability of the Yes side of its lead outcome. Today it is the
 * last trade seen on the live fills; a later unit adds the price read from the books, as another `kind`.
 */
export const hip4PriceSchema = z.object({
  /** 0 to 1, exclusive; null with a `reason` when nothing says it. */
  value: z.number().nullable(),
  /** `last`: the price of the last trade. Null with `value`. */
  kind: z.enum(['last']).nullable(),
  /** When that trade happened, epoch ms; how old the price is. */
  at: z.number().int().nullable(),
  /** The outcome priced: the market itself, or the named outcome of a question with the most contracts. */
  outcomeId: z.number().int().min(0),
  /** That outcome's name within its question; null when the outcome is the market. */
  outcomeName: z.string().nullable(),
  /** True when the trade was on the No side: the value is `1 - its price` (the two sides are one book, mirrored). */
  complement: z.boolean(),
  reason: z.enum([HIP4_REASON.NO_TRADE_SEEN, HIP4_REASON.FILLS_FEED_OFF]).nullable(),
});
export type Hip4Price = z.infer<typeof hip4PriceSchema>;

/** A market of a list that shows prices: the shared row, its state and the price of its lead outcome. The same on the Markets tab and on a deployer's page. */
export const hip4PricedMarketSchema = hip4OverviewMarketSchema.extend({ price: hip4PriceSchema });
export type Hip4PricedMarket = z.infer<typeof hip4PricedMarketSchema>;
