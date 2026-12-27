import { SPOT_AUCTION_STALE_AFTER_MS, SPOT_MARKET_STALE_AFTER_MS } from '../../../constants/spot';
import type { PerpsSource } from '../../../contracts/perps/status';
import type { SpotRegistry } from '../../../contracts/spot/copies';
import { SPOT_REASON } from '../../../contracts/spot/status';
import { gate } from '../../hip4/hip4.parts';
import { missingPart, type Part } from '../../perps/perps.overview';
import { ageStatus } from '../../perps/perps.reference';
import type { SpotModel } from './spot.model';
import { spotRegistryCounts } from './spot.registry';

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

/** The registry as an input: missing until one listed token is known, `partial` while one has not been asked for. */
export function registryPart(model: SpotModel | null, registry: SpotRegistry | null): Part {
  const counts = model && registry ? spotRegistryCounts(model, registry) : null;
  if (!counts || counts.known === 0) return missingPart(SPOT_REASON.DEPLOYERS_UNREAD);
  return counts.unread > 0 ? gap(model, SPOT_REASON.DEPLOYERS_UNREAD) : gate('ok', model?.readAt ?? null, [], HYPERLIQUID);
}

/**
 * The deploy state as an input: `stale` once read more than five minutes ago, or while it still shows a slot that has
 * ended (an old state whatever its read time says).
 */
export function deployStatePart(readAt: number | null, slotEndAt: number, now: number): Part {
  const old = (readAt !== null && now - readAt > SPOT_AUCTION_STALE_AFTER_MS) || now - slotEndAt > SPOT_AUCTION_STALE_AFTER_MS;
  return gate(old ? 'stale' : 'ok', readAt, old ? [SPOT_REASON.AUCTION_STALE] : [], HYPERLIQUID);
}
