import { z } from 'zod';
import { blockSchema } from './overview';

/**
 * `GET /perps/stop-book`: for each of three markets, the stop orders not yet triggered, by price level. Dollars are size
 * times trigger price. A level is 1 % of the price at the read, centred on it: `offset` 0.02 holds the triggers from 1.5 %
 * to 2.5 % above that price. Take profit orders are not stops and are left out, and so are the orders placed more than 7
 * days before the read (`STOP_BOOK_LOOKBACK_DAYS`).
 *
 * Behind `PERPS_STOP_BOOK_ENABLED` (off by default: a paid read). Off, each block is `unavailable` with
 * `STOP_BOOK_REASON.OFF` and nothing is read.
 */
export const STOP_BOOK_REASON = {
  /** The switch is off: nothing is collected. */
  OFF: 'PERPS_STOP_BOOK_OFF',
  /** The switch is on and this market is not read yet. */
  WAITING: 'PERPS_STOP_BOOK_WAITING',
  /** The credit bounds of this chart hold the reads: the day's ceiling, or the most one call may cost, not declared yet or too low. */
  CEILING: 'PERPS_STOP_BOOK_CEILING',
  /** The book held is more than two periods old. */
  STALE: 'PERPS_STOP_BOOK_STALE',
  /** An answer of the data source was not in the shape expected: the paid read has stopped, until the key is deleted. */
  UNREADABLE: 'PERPS_STOP_BOOK_UNREADABLE',
} as const;

const count = z.number().int().min(0);
const side = z.object({ count, usd: z.number() });

export const stopBookLevelSchema = z.object({
  /** The middle of the level against the price, a fraction. */
  offset: z.number(),
  /** Stops that sell, then stops that buy. */
  sell: side,
  buy: side,
});
export type StopBookLevel = z.infer<typeof stopBookLevelSchema>;

export const stopBookDataSchema = z.object({
  /** The market's price (Hyperliquid's mark) the levels are counted from. */
  price: z.number().positive(),
  /** Stop orders of the answer, every distance. */
  stops: count,
  /** Stops that close a whole position: they give no size and are in no dollar figure. */
  noSize: count,
  /** Stops further than the last level. */
  beyond: z.object({ sell: side, buy: side }),
  /** From the lowest price to the highest. */
  levels: z.array(stopBookLevelSchema),
});
export type StopBookData = z.infer<typeof stopBookDataSchema>;

export const stopBookSchema = z.object({ markets: z.array(z.object({ coin: z.string(), block: blockSchema(stopBookDataSchema) })) });
export type StopBook = z.infer<typeof stopBookSchema>;
