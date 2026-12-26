import type { SpotHolderCheck } from '../../../contracts/spot/copies';
import type { TokenHoldersPage } from '../tokenHolders.service';

/**
 * What the cap rule keeps of one token's holder list (the largest holders first, spot and staked balances added); null
 * when the list says nothing (an unknown token, no balance). The system address is looked for in the rows given: below
 * the largest 10,000 holders its balance is negligible and reads 0.
 */
export function holderCheckOf(page: Pick<TokenHoldersPage, 'holders' | 'holdersCount' | 'totalBalance' | 'lastUpdate'>, systemAddress: string, now: number): SpotHolderCheck | null {
  const largest = page.holders[0];
  if (!largest || page.holdersCount < 1 || !(page.totalBalance > 0)) return null;
  const system = page.holders.find((holder) => holder.address.toLowerCase() === systemAddress);
  return {
    largestShare: Math.min(1, largest.amount / page.totalBalance),
    systemBalance: system?.amount ?? 0,
    holders: page.holdersCount,
    listAt: page.lastUpdate > 0 ? Math.round(page.lastUpdate * 1000) : now,
    checkedAt: now,
  };
}
