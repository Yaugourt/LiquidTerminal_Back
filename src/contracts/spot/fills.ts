import { z } from 'zod';
import { tradeSideSchema } from '../perps/order-flow';

/*
 * The spot trades the live fills consumer keeps, and what its Redis copies hold. A copy that does not match is not the
 * one this version writes: it reads as missing.
 */

const time = z.number().int();

/**
 * One trade, one line, though the exchange reports it as two fills. `takerSide` is the side that took liquidity (null
 * when the fills of the feed did not say). `px` is in the pair's quote token, `sz` in its base token.
 */
export const spotTradeSchema = z.object({
  tid: z.number(),
  time,
  px: z.number(),
  sz: z.number(),
  takerSide: tradeSideSchema.nullable(),
  buyer: z.string().nullable(),
  seller: z.string().nullable(),
});
export type SpotTrade = z.infer<typeof spotTradeSchema>;

export const spotGapSchema = z.object({ fromMs: time, toMs: time });
export type SpotGap = z.infer<typeof spotGapSchema>;

/**
 * What the copies of the trades cover: every trade from `since` to `through`, the holes apart. `since` is null before
 * the consumer has ever listened.
 */
export const spotFillsCoverageSchema = z.object({ since: time.nullable(), through: time, gaps: z.array(spotGapSchema) });
export type SpotFillsCoverageCopy = z.infer<typeof spotFillsCoverageSchema>;
