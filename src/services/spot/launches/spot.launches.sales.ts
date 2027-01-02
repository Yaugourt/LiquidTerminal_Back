import { SPOT_HYPE_GAS_SINCE_MS, SPOT_REMOVED_SALE_TIME } from '../../../constants/spot';
import type { SpotSaleRef, SpotSaleTokenReason } from '../../../contracts/spot/launches';
import type { AuctionInfo } from '../../../types/auction.types';
import { spotTokenRef, type SpotModel, type SpotToken } from '../section/spot.model';
import { matchSpotSales } from '../section/spot.sales';

/*
 * The list of past sales as the Launches tab reads it: each sale with its token, by the one match of the section. The
 * name the list gives a sale is read by that match only and goes no further. Pure.
 */

export interface SpotLaunchSale {
  at: number;
  /** The gas paid, in `currency`. */
  paid: number;
  currency: 'HYPE' | 'USDC';
  /** Lowercase. */
  deployer: string;
  token: SpotToken | null;
  noToken: SpotSaleTokenReason | null;
}

const isSale = (entry: AuctionInfo): boolean =>
  typeof entry?.name === 'string' && typeof entry.deployer === 'string' && Number.isFinite(entry.time) && Number.isFinite(Number(entry.deployGas));

/** Every readable sale of the list, the oldest first. Without a model no sale has a token. */
export function spotLaunchSales(model: SpotModel | null, list: readonly AuctionInfo[]): SpotLaunchSale[] {
  const readable = list.filter(isSale);
  const matches = model
    ? matchSpotSales(model, readable)
    : readable.map((sale) => ({ sale, token: null, removed: sale.time === SPOT_REMOVED_SALE_TIME }));
  return matches
    .map(({ sale, token, removed }): SpotLaunchSale => ({
      at: sale.time,
      // The list writes HYPE amounts with a minus sign.
      paid: Math.abs(Number(sale.deployGas)),
      currency: sale.time >= SPOT_HYPE_GAS_SINCE_MS ? 'HYPE' : 'USDC',
      deployer: sale.deployer.toLowerCase(),
      token,
      noToken: token ? null : removed ? 'not_listed' : model ? 'unmatched' : 'market_unread',
    }))
    .sort((a, b) => a.at - b.at);
}

export const spotSaleRef = (sale: SpotLaunchSale): SpotSaleRef => ({
  at: sale.at,
  paidHype: sale.paid,
  token: sale.token && spotTokenRef(sale.token),
  tokenReason: sale.noToken,
});
