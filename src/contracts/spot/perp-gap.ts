import { z } from 'zod';
import { blockSchema } from '../perps/overview';

/**
 * `GET /spot/perp-gap`: per closed UTC hour, the closing price of a spot pair and of the perp of the same asset. A gap in
 * basis points is (spot / perp - 1) x 10,000: under 0 spot is cheaper. 7 days at most.
 *
 * Behind `SPOT_PERP_GAP_ENABLED` (off by default: turning it on is the owner's decision; the spot closes are Hyperliquid's
 * `candleSnapshot`, the perp closes are the lines the Perpetuals page already keeps). Off, the block is `unavailable` with `PERP_GAP_REASON.OFF` and nothing is read.
 */
export const PERP_GAP_REASON = {
  /** The switch is off: nothing is collected. */
  OFF: 'SPOT_PERP_GAP_OFF',
  /** The switch is on and no hour has both closes yet. */
  NOT_READ: 'SPOT_PERP_GAP_NOT_READ',
  /** A pair of the four has no hour with both closes. */
  PAIR_MISSING: 'SPOT_PERP_GAP_PAIR_MISSING',
  STALE: 'SPOT_PERP_GAP_STALE',
} as const;

const closes = z.array(z.number().nullable());

export const perpGapPairSchema = z.object({
  /** The perp market: `BTC`. */
  id: z.string(),
  /** The spot token set against it: `UBTC`. */
  token: z.string(),
  /** Start of the hour of the first point; point `i` is `t0 + i` hours. */
  t0: z.number().int(),
  /** Closing price of each hour, null where there is none. Same length. */
  spot: closes,
  perp: closes,
});
export type PerpGapPair = z.infer<typeof perpGapPairSchema>;

export const spotPerpGapSchema = z.object({
  block: blockSchema(z.object({ pairs: z.array(perpGapPairSchema) })),
});
export type SpotPerpGap = z.infer<typeof spotPerpGapSchema>;
