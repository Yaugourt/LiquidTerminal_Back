import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * `GET /hip3/new-market-volume`: each HIP-3 market's dollar volume on the UTC day 1, 7, 30 and 90 days after the day it was
 * listed (its first successful registration), delisted markets included. A day is Hyperliquid's 24 h volume of our hourly
 * table at 23:00 where the table holds it, else the day's candle of Hyperliquid's `candleSnapshot` (units times closing price).
 *
 * Behind `HIP3_NEW_MARKET_VOLUME_ENABLED` (off by default: turning it on is the owner's decision). Off, the block is `unavailable`
 * with `NEW_MARKET_VOLUME_REASON.OFF` and nothing is read.
 */
export const NEW_MARKET_VOLUME_REASON = {
  /** The switch is off: nothing is collected. */
  OFF: 'HIP3_NEW_MARKET_VOLUME_OFF',
  /** The switch is on and no day is found yet. */
  NOT_READ: 'HIP3_NEW_MARKET_VOLUME_NOT_READ',
  /** Some days past are not looked up yet. */
  FILLING: 'HIP3_NEW_MARKET_VOLUME_FILLING',
  STALE: 'HIP3_NEW_MARKET_VOLUME_STALE',
} as const;

const volume = z.number().nullable();

export const newMarketSchema = z.object({
  id: z.string(),
  /** The UTC day of the first successful registration. */
  listed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Dollars traded on the day this many days after `listed`. Null: not reached, not looked up yet, or no figure. */
  d1: volume,
  d7: volume,
  d30: volume,
  d90: volume,
});
export type NewMarket = z.infer<typeof newMarketSchema>;

export const hip3NewMarketVolumeSchema = z.object({
  block: blockSchema(
    z.object({
      /** Markets with at least one of the four days, oldest listing first. */
      markets: z.array(newMarketSchema),
      /** Days past that are still to be looked up. */
      pending: z.number().int(),
      /** How many of the figures come from our table, and how many from a day candle. */
      fromTable: z.number().int(),
      fromCandles: z.number().int(),
    })
  ),
});
export type Hip3NewMarketVolume = z.infer<typeof hip3NewMarketVolumeSchema>;
