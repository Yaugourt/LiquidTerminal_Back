import type { Hip4FeeLadder } from '../../contracts/hip4/deployers';
import type { Hip4MarketRow } from '../../contracts/hip4/digest';
import type { Hip4Outcome } from '../../contracts/hip4/markets';

/*
 * What a deployer's fee scale means, as Hyperliquid's rule gives it: a user pays the base rate times
 * `scale + max(scale, 1)`, and the deployer receives the part `scale` of that. The base rate of outcome markets is not
 * known, so nothing here turns a scale into an amount of money. Pure: no I/O.
 */

/** How many times the base rate a user pays on a market with this scale: `scale + max(scale, 1)` (2 at scale 1). */
export function userPaysMultiple(scale: number): number {
  return scale + Math.max(scale, 1);
}

/** The part of a fee the deployer receives at this scale: `scale / (scale + max(scale, 1))` (0.5 at scale 1, 0 at scale 0). */
export function deployerShareOfFee(scale: number): number {
  return scale / userPaysMultiple(scale);
}

/**
 * The scales really written on a set of open markets, the lowest first, each with the outcomes and markets that write
 * it, and what the rest write none. A question applies one scale to all its outcomes (checked on the four recorded
 * readings), so its market row carries it. Only values the list shows: the other values of the documentation are never rungs.
 */
export function feeLadderOf(markets: readonly Hip4MarketRow[], outcomes: readonly Hip4Outcome[]): Hip4FeeLadder {
  const rungs = new Map<number, { outcomes: number; markets: number }>();
  const rung = (scale: number) => {
    const held = rungs.get(scale) ?? { outcomes: 0, markets: 0 };
    rungs.set(scale, held);
    return held;
  };
  const notWritten = { outcomes: 0, markets: 0 };
  for (const outcome of outcomes) {
    if (outcome.feeScale === null) notWritten.outcomes += 1;
    else rung(outcome.feeScale).outcomes += 1;
  }
  for (const market of markets) {
    if (market.feeScale === null) notWritten.markets += 1;
    else rung(market.feeScale).markets += 1;
  }
  return {
    ladder: [...rungs]
      .sort(([a], [b]) => a - b)
      .map(([scale, held]) => ({ scale, outcomes: held.outcomes, markets: held.markets, userPaysMultiple: userPaysMultiple(scale), deployerShare: deployerShareOfFee(scale) })),
    notWritten,
  };
}
