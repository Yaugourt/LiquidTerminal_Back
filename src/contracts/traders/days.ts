import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * What `GET /traders/days` answers inside `{ success: true, data }`: one row per CLOSED UTC day, oldest first, one block
 * per source so that a page can put two of them side by side by day. `day` is the first moment of the UTC day, epoch
 * milliseconds. A day a source does not have has no row: it is missing, never 0. Money is in US dollars.
 */

const day = z.number().int();
const count = z.number().int().nonnegative();

/**
 * `active`: the addresses with at least one fill in the UTC day. Our sample of the data indexer's 24 h count taken in the
 * last hour of the day: it covers that day alone, where an earlier sample would hold part of the day before.
 */
export const tradersActiveDaysSchema = z.object({ rows: z.array(z.object({ day, count })) });

/** `fees`: the fees paid on Hyperliquid in the UTC day (spot and perpetuals), sampled in the same hour as `active`. */
export const tradersFeesDaysSchema = z.object({ rows: z.array(z.object({ day, usd: z.number().nonnegative() })) });

export const liquidatedDaySchema = z.object({
  day,
  /** Addresses liquidated at least once in the day. */
  wallets: count,
  /** Liquidations (one address, one market, one transaction), and their dollars. */
  events: count,
  usd: z.number().nonnegative(),
});
export type LiquidatedDay = z.infer<typeof liquidatedDaySchema>;

/** `liquidated`: from our own liquidation table. `leftOut`: days whose hours are not all in the table, given no figure. */
export const tradersLiquidatedDaysSchema = z.object({ rows: z.array(liquidatedDaySchema), leftOut: z.array(day) });

/** `btc`: the daily closes of Hyperliquid's BTC perpetual, over the days `active` covers. */
export const tradersBtcDaysSchema = z.object({ rows: z.array(z.object({ day, close: z.number().positive() })) });

export const tradersDaysSchema = z.object({
  active: blockSchema(tradersActiveDaysSchema),
  fees: blockSchema(tradersFeesDaysSchema),
  liquidated: blockSchema(tradersLiquidatedDaysSchema),
  btc: blockSchema(tradersBtcDaysSchema),
});
export type TradersDays = z.infer<typeof tradersDaysSchema>;
