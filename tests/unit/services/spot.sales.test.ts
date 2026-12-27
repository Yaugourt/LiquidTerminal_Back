/** The one match of a past sale with a listed token. Pure. */
import { SPOT_REMOVED_SALE_TIME } from '../../../src/constants/spot';
import { matchSpotSales } from '../../../src/services/spot/section/spot.sales';
import { spotMarketCap } from '../../../src/services/spot/section/spot.market-cap';
import { spotRecordOfSale } from '../../../src/services/spot/section/spot.registry';
import type { AuctionInfo } from '../../../src/types/auction.types';
import { model, NOW, record, UNIT } from '../../fixtures/spot/market';

const sale = (name: string, over: Partial<AuctionInfo> = {}): AuctionInfo => ({ name, time: NOW - 1_000, deployer: '0xAB', deployGas: '-500.0', ...over });
const matched = (sales: AuctionInfo[]) => matchSpotSales(model(), sales).map((row) => [row.sale.name, row.token?.index ?? null, row.removed]);

describe('matchSpotSales', () => {
  it('gives a sale the one listed token of its name, in the order of the list', () => {
    expect(matched([sale('LONE'), sale('GONE'), sale('HYPE')])).toEqual([
      ['LONE', 400, false],
      ['GONE', null, false],
      ['HYPE', 150, false],
    ]);
  });

  it('gives no token when two sales or two tokens have the name', () => {
    expect(matched([sale('LONE'), sale('LONE', { time: NOW - 2_000 })])).toEqual([
      ['LONE', null, false],
      ['LONE', null, false],
    ]);
    const twice = model();
    twice.tokens.push({ ...twice.tokens.find((token) => token.name === 'LONE')!, index: 401 });
    expect(matchSpotSales(twice, [sale('LONE')])[0].token).toBeNull();
  });

  it('never gives a token the sale of the token no longer listed, even one of the same name', () => {
    expect(matched([sale('LONE', { time: SPOT_REMOVED_SALE_TIME })])).toEqual([['LONE', null, true]]);
    // That sale does not count against another of the name.
    expect(matched([sale('LONE', { time: SPOT_REMOVED_SALE_TIME }), sale('LONE')])[1]).toEqual(['LONE', 400, false]);
  });
});

describe('the record of a sale', () => {
  it('holds the deployer, the time and the gas, and no supply', () => {
    expect(spotRecordOfSale(sale('X'))).toEqual({ source: 'sale', deployer: '0xab', deployedAt: NOW - 1_000, deployGas: 500, maxSupply: null });
  });

  it('gives no cap: the supply is as unread as without it', () => {
    const market = model().markets.get(150)!;
    const held = record({ source: 'sale', deployer: UNIT, maxSupply: null });
    expect(spotMarketCap(market.token, market, held, undefined, NOW).reason).toBe('details_unread');
    expect(spotMarketCap(market.token, market, { ...held, source: 'details' }, undefined, NOW).reason).toBe('bridged');
  });
});
