import { SPOT_MARKET_STALE_AFTER_MS } from '../../../constants/spot';
import type { PerpsSource } from '../../../contracts/perps/status';
import { SPOT_REASON } from '../../../contracts/spot/status';
import { gate } from '../../hip4/hip4.parts';
import { missingPart, type Part } from '../../perps/perps.overview';
import { ageStatus } from '../../perps/perps.reference';
import type { SpotModel } from './spot.model';

/* The inputs the blocks of more than one page of the section are made of. Pure. */

const HYPERLIQUID: PerpsSource[] = ['hyperliquid'];

/** The market reading as an input of a block: `stale` past three minutes, `partial` when a traded pair has no price. */
export function marketPart(model: SpotModel | null, now: number): Part {
  if (!model) return missingPart(SPOT_REASON.MARKET_NO_COPY);
  const age = ageStatus(model.readAt, now, SPOT_MARKET_STALE_AFTER_MS);
  const unpriced = model.pairs.some((pair) => !model.quotePrices.has(pair.quote.index) && (pair.volumeQuote ?? 0) > 0);
  const reasons = [...(age === 'stale' ? [SPOT_REASON.MARKET_STALE] : []), ...(unpriced ? [SPOT_REASON.PAIRS_UNPRICED] : [])];
  return gate(age === 'stale' ? 'stale' : unpriced ? 'partial' : 'ok', model.readAt, reasons, HYPERLIQUID);
}

/** A gap in an otherwise readable block: the figures cover the rest. It keeps the market's time, the live input. */
export const gap = (model: SpotModel | null, reason: string): Part => gate('partial', model?.readAt ?? null, [reason], []);
