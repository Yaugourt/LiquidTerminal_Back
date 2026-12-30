import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * `GET /traders/win-rate`: how often each tracked trader won and what they earned, over the last 24 hours.
 *
 * The traders are the 50 addresses with the most volume and the 50 with the most trades of the data indexer's own 24 h
 * ranking: chosen by activity, never by result, or the answer would be in the choice. An address is not a person, and
 * these are not all the traders. The data indexer does not say for this list what a trade is nor whether the fees are in the result.
 */
export const winRateTraderSchema = z.object({
  address: z.string(),
  /** Winning trades over trades, 0 to 1. */
  winRate: z.number().min(0).max(1),
  /** Net result in dollars. */
  result: z.number(),
  volume: z.number(),
  trades: z.number().int(),
  /** In the vault list; null when the list could not be read. */
  vault: z.boolean().nullable(),
});
export type WinRateTrader = z.infer<typeof winRateTraderSchema>;

const sideSchema = z.object({
  traders: z.number().int(),
  /** With a result above zero. */
  gained: z.number().int(),
  /** Null without a trader. */
  medianResult: z.number().nullable(),
});
export type WinRateSide = z.infer<typeof sideSchema>;

export const tradersWinRateSchema = z.object({
  block: blockSchema(
    z.object({
      hours: z.number().int(),
      /** Trades an address needs to be drawn. */
      minTrades: z.number().int(),
      /** Addresses in the lists, and those left out for too few trades. */
      listed: z.number().int(),
      tooFewTrades: z.number().int(),
      /** By volume, the largest first. */
      traders: z.array(winRateTraderSchema),
      /** Those that won more than half of their trades, and the others. */
      often: sideSchema,
      others: sideSchema,
    })
  ),
});
export type TradersWinRate = z.infer<typeof tradersWinRateSchema>;
