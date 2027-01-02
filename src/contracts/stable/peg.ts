import { z } from 'zod';
import { bookFiguresSchema, deviationSchema, supplySymbolSchema } from './shared';
import { count, nullableNumber, stableBlockSchema, stablePageSchema } from './status';

/** `GET /stablecoins/peg[?history=7d|14d|30d|90d|all]`, in the `{ success: true, data }` envelope. Units and rules: `status.ts`. */

/** `[price, size in dollars]`, best first, for the chart of the book. */
const bookSide = z.array(z.tuple([z.number(), z.number()]));
export const pegBookSchema = bookFiguresSchema.extend({
  symbol: z.string(),
  /** True: a stablecoin that is not counted. Behind the switch "Show thin markets", with no judgement and in no count. */
  thin: z.boolean(),
  volume24hUsd: nullableNumber,
  bids: bookSide,
  asks: bookSide,
});
export type PegBook = z.infer<typeof pegBookSchema>;

export const pegTradingSchema = z.object({
  symbol: supplySymbolSchema,
  volume24hUsd: nullableNumber,
  /** Of the real supply of the Supply page; null when it is not read. */
  volumeShareOfRealSupply: nullableNumber,
  /** The figures of 14 days are in `deviation`, window `14d`. */
  hoursTraded14d: count,
  volume14dUsd: z.number(),
  trades14d: count,
  medianTradesAnHour: nullableNumber,
});

export const stablePegSchema = z.object({
  page: stablePageSchema,
  /** Over the pairs of the counted stablecoins against USDC, however many they are. */
  glance: stableBlockSchema(
    z.object({
      pairs: count,
      midsWithin20bp: count,
      /** Pairs with $100K on each side within 0.2 %. */
      deepBooks: count,
      /** Null while the hourly candles are not read. */
      hours14d: z.object({ beyond20bp: count, counted: count }).nullable(),
      volume24hUsd: nullableNumber,
    })
  ),
  books: stableBlockSchema(z.object({ rows: z.array(pegBookSchema) })),
  deviation: stableBlockSchema(z.object({ rows: z.array(deviationSchema) })),
  trading: stableBlockSchema(z.object({ rows: z.array(pegTradingSchema) })),
});
export type StablePeg = z.infer<typeof stablePegSchema>;
