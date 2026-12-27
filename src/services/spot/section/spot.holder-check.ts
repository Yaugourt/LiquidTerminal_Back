import * as displayNames from '../../../clients/hyperliquid/spot/unit.json';
import { SPOT_HOLDER_LIST_MIN_VOLUME_USD, SPOT_HOLDER_LISTS_MAX, SPOT_TOP_TOKENS } from '../../../constants/spot';
import type { SpotHolderCheck, SpotRegistry } from '../../../contracts/spot/copies';
import type { TokenHoldersPage } from '../tokenHolders.service';
import { spotMarketCap } from './spot.market-cap';
import type { SpotModel, SpotToken } from './spot.model';

/* Whose holder list the section reads and what it keeps of one, shared by the loop and the pages. Pure. */

/** What the site calls some tokens instead of their name. */
const DISPLAY_NAMES: ReadonlyMap<string, unknown> = new Map(Object.entries(displayNames));

/**
 * The names that do not point at one token, lowercased. The holders service takes a name without its case and reads the
 * display name of a token first (`unit.json`: "PUMP" is UPUMP), so the list it would give under such a name may be the
 * one of another token.
 */
function sharedNames(model: SpotModel): ReadonlySet<string> {
  const displayed = model.ranked.flatMap((market) => {
    const name = DISPLAY_NAMES.get(market.token.name);
    return typeof name === 'string' ? [name] : [];
  });
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const name of [...model.tokens.map((token) => token.name), ...displayed]) {
    const key = name.toLowerCase();
    (seen.has(key) ? shared : seen).add(key);
  }
  return shared;
}

/**
 * The tokens whose holder list is read, the most traded first, `SPOT_HOLDER_LISTS_MAX` at most: those whose cap now
 * depends on it (every earlier reason of the cap rule passes) and the bridged ones, for the facts of their list. A token
 * needs `SPOT_HOLDER_LIST_MIN_VOLUME_USD` of volume in 24 hours, but the ten most traded are read whatever theirs.
 */
export function spotHolderCandidates(model: SpotModel, registry: SpotRegistry | null, now: number): SpotToken[] {
  const shared = sharedNames(model);
  return model.ranked
    .filter((market, rank) => rank < SPOT_TOP_TOKENS || market.volumeUsd >= SPOT_HOLDER_LIST_MIN_VOLUME_USD)
    .filter((market) => {
      // Without a holder list the rule stops at `holders_unread` exactly for the tokens that pass every earlier reason.
      const { reason } = spotMarketCap(market.token, market, registry?.tokens[market.token.tokenId], undefined, now);
      return reason === 'holders_unread' || reason === 'bridged';
    })
    .filter((market) => !shared.has(market.token.name.toLowerCase()))
    .slice(0, SPOT_HOLDER_LISTS_MAX)
    .map((market) => market.token);
}

/**
 * What is kept of one token's holder list (the largest holders first, spot and staked balances added); null when the
 * list says nothing (an unknown token, no balance). The system address is looked for in the rows given: below the
 * largest 10,000 holders its balance is negligible and reads 0.
 */
export function holderCheckOf(page: Pick<TokenHoldersPage, 'holders' | 'holdersCount' | 'totalBalance' | 'lastUpdate'>, systemAddress: string, now: number): SpotHolderCheck | null {
  const largest = page.holders[0];
  if (!largest || page.holdersCount < 1 || !(page.totalBalance > 0)) return null;
  const system = page.holders.find((holder) => holder.address.toLowerCase() === systemAddress);
  return {
    largestShare: Math.min(1, largest.amount / page.totalBalance),
    largestHolder: largest.address.toLowerCase(),
    heldOutside: Math.max(0, page.totalBalance - largest.amount),
    systemBalance: system?.amount ?? 0,
    holders: page.holdersCount,
    listAt: page.lastUpdate > 0 ? Math.round(page.lastUpdate * 1000) : now,
    checkedAt: now,
  };
}
