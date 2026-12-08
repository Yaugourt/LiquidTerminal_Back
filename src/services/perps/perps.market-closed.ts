import { MARKET_CLOSED_EVERY_MS } from '../../constants/perps.market';
import type { MarketClosedSummary } from '../../contracts/perps/market';
import { parseClosedSummary } from './perps.order-flow-loops.service';

/*
 * The closed-trades summary of one market, without any I/O: which market to read next, and what a provider answer
 * makes of a market's copy. The loop that calls the provider is in `perps.market-closed.service.ts`.
 */

/** What picking the next market needs. */
export interface MarketDueInput {
  /** The tradable markets, in the order they are preferred when equally old (largest first, so a cold start fills the busy ones first). */
  markets: readonly string[];
  /** The time of the last successful read of each market, as known; a market with none has never been read. */
  readAt: ReadonlyMap<string, number>;
  /** Markets whose last read failed, with the time they may be tried again. */
  failedUntil: ReadonlyMap<string, number>;
  now: number;
}

/**
 * The market to read now, or null when none is due: the one read longest ago (a market never read comes before any),
 * once `MARKET_CLOSED_EVERY_MS` has passed since its read. Ties keep the caller's order. The reads thus spread
 * themselves along the period instead of coming in a burst.
 */
export function nextDueMarket(input: MarketDueInput): string | null {
  let best: { id: string; at: number } | null = null;
  for (const id of input.markets) {
    if ((input.failedUntil.get(id) ?? 0) > input.now) continue;
    const at = input.readAt.get(id) ?? Number.NEGATIVE_INFINITY;
    if (input.now - at < MARKET_CLOSED_EVERY_MS) continue;
    if (best === null || at < best.at) best = { id, at };
  }
  return best ? best.id : null;
}

/**
 * The summary of a market from the provider's answer, or null when the answer is not a usable summary (no trade
 * count or no result). The provider's top-coins list is dropped: asked for one coin, it only names that coin.
 */
export function marketClosedSummary(answer: unknown): MarketClosedSummary | null {
  const parsed = parseClosedSummary(answer);
  if (!parsed) return null;
  const { topCoins: _topCoins, ...summary } = parsed;
  return summary;
}
