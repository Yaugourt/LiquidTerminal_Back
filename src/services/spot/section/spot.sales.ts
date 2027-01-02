import { SPOT_REMOVED_SALE_TIME } from '../../../constants/spot';
import type { AuctionInfo } from '../../../types/auction.types';
import type { SpotModel, SpotToken } from './spot.model';

/*
 * THE match of the past sales of deploy slots (`hypurrscan:auctions`) with the listed tokens, one function for every
 * page. A sale names a token and carries no token id, and names are not unique: a sale is given to a token only when
 * one listed token has that name and one sale names it. Pure.
 */

export interface SpotSaleMatch {
  sale: AuctionInfo;
  /** The listed token the sale is of, beyond doubt; null when its name points at none or at several. */
  token: SpotToken | null;
  /** The sale of the token the site no longer lists: it has no token, and its name is never shown. */
  removed: boolean;
}

function countByName(rows: ReadonlyArray<{ name: string }>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  return counts;
}

/** Every sale, in the order of the list, with the token it is of. */
export function matchSpotSales(model: SpotModel, sales: readonly AuctionInfo[]): SpotSaleMatch[] {
  const isRemoved = (sale: AuctionInfo): boolean => sale.time === SPOT_REMOVED_SALE_TIME;
  const sold = countByName(sales.filter((sale) => !isRemoved(sale)));
  const listed = countByName(model.tokens);
  const byName = new Map(model.tokens.map((token) => [token.name, token]));
  return sales.map((sale) => {
    const removed = isRemoved(sale);
    const beyondDoubt = !removed && listed.get(sale.name) === 1 && sold.get(sale.name) === 1;
    return { sale, token: beyondDoubt ? (byName.get(sale.name) as SpotToken) : null, removed };
  });
}
