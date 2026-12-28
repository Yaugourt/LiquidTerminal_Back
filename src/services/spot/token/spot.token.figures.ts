import {
  SPOT_BOOK_BAND_BP,
  SPOT_BOOK_ORDER_USD,
  SPOT_BOOK_PAIRS,
  SPOT_HYPE_GAS_SINCE_MS,
  SPOT_LATEST_TRADES_SHOWN,
  SPOT_QUOTE_OF_ROWS,
  SPOT_THIN_PAIR_SHARE,
  SPOT_THIN_PAIR_VOLUME_USD,
} from '../../../constants/spot';
import type { SpotBooksCopy, SpotHolderCheck, SpotRegistry, SpotTokenRecord } from '../../../contracts/spot/copies';
import type { SpotTrade } from '../../../contracts/spot/fills';
import type {
  SpotTokenHead,
  SpotTokenOrigin,
  SpotTokenPairs,
  SpotTokenQuoteOf,
  SpotTokenSupply,
  SpotTokenTrade,
} from '../../../contracts/spot/token';
import type { AuctionInfo } from '../../../types/auction.types';
import { bookRow, changeOf, priceOf, volumeOf } from '../markets/spot.markets.figures';
import { isPlaceholder, newTokenAgeDays, spotMarketCap, spotSystemAddress } from '../section/spot.market-cap';
import { sharedNames } from '../section/spot.holder-check';
import { isTraded, pairsByVolume, shareOf, spotPairRef, spotTokenRef, type SpotModel, type SpotPair, type SpotToken, type SpotTokenMarket } from '../section/spot.model';
import { bridgedOf, spotTokenRecordOf } from '../section/spot.registry';
import { matchSpotSales } from '../section/spot.sales';
import { tradeValueUsd } from '../section/spot.trades';
import type { TokenDetailsSummary } from '../tokenDetails.service';
import { marketFigures } from '../tokens/spot.tokens.figures';

/*
 * The figures of the page of one Spot token. Pure: no I/O, no clock but the one given. The rules of a price, a change,
 * a volume, a book and a market cap are those of the other pages of the section.
 */

/** The details held of one token and when Hyperliquid was read for them. */
export interface SpotDetails {
  details: TokenDetailsSummary;
  readAt: number;
}

/** The token a page is of, with what the market says of it. */
export interface SpotSubject {
  token: SpotToken;
  market: SpotTokenMarket | null;
  quoted: SpotPair[];
}

export function spotSubject(model: SpotModel, index: number): SpotSubject | null {
  const token = model.tokens.find((entry) => entry.index === index);
  if (!token) return null;
  return { token, market: model.markets.get(index) ?? null, quoted: pairsByVolume(model).filter((pair) => pair.quote.index === index) };
}

export function tokenHead(model: SpotModel, { token, market, quoted }: SpotSubject, registry: SpotRegistry | null, check: SpotHolderCheck | undefined, now: number): SpotTokenHead {
  const figures = marketFigures(token, market, (market?.pairs.length ?? 0) + quoted.length);
  const cap = spotMarketCap(token, market, registry?.tokens[token.tokenId], check, now);
  return {
    token: spotTokenRef(token),
    tokenId: token.tokenId,
    fullName: token.fullName,
    bridged: bridgedOf(registry, token),
    canonical: market?.pairs.some((pair) => pair.coin.includes('/')) ?? false,
    placeholderSupply: cap.reason === 'placeholder_supply' || figures.supplyReason === 'placeholder_supply',
    systemAddress: spotSystemAddress(token.index),
    holdersName: sharedNames(model).has(token.name.toLowerCase()) ? null : token.name,
    basePairs: market?.pairs.length ?? 0,
    quotePairs: quoted.length,
    pair: market?.pairs[0]?.coin ?? null,
    price: figures.price,
    priceReason: figures.priceReason,
    volume24h: figures.volume24h,
    volumeReason: figures.volumeReason,
    marketCap: cap,
  };
}

/** `books` null: no copy, or the books are off; every pair then reads `not_read`. */
export function tokenPairs(model: SpotModel, { market }: SpotSubject, registry: SpotRegistry | null, books: SpotBooksCopy | null, now: number): SpotTokenPairs {
  const total = market?.volumeUsd ?? 0;
  const rows = (market?.pairs ?? []).map((pair) => {
    const volume = volumeOf(pair);
    const share = volume.volume24h === null ? null : shareOf(volume.volume24h, total);
    const { readAt, source, reason, spreadBp, depthUsd, depthAtLeast, depthReason, buyBp, sellBp, costBp, costReason } = bookRow(pair, registry, books ?? { books: {}, failed: {} }, now);
    return {
      ...spotPairRef(pair),
      ...priceOf(pair),
      ...changeOf(pair),
      volumeQuote: pair.volumeQuote,
      ...volume,
      shareOfToken: share,
      thin: volume.volume24h === null ? null : volume.volume24h < SPOT_THIN_PAIR_VOLUME_USD || (share ?? 0) < SPOT_THIN_PAIR_SHARE,
      quoteUsd: model.quotePrices.get(pair.quote.index) ?? null,
      book: { readAt, source, reason, spreadBp, depthUsd, depthAtLeast, depthReason, buyBp, sellBp, costBp, costReason },
    };
  });
  return {
    rules: { thinShare: SPOT_THIN_PAIR_SHARE, thinVolumeUsd: SPOT_THIN_PAIR_VOLUME_USD, orderUsd: SPOT_BOOK_ORDER_USD, bandBp: SPOT_BOOK_BAND_BP, booksRead: SPOT_BOOK_PAIRS },
    rows,
  };
}

export function tokenQuoteOf({ quoted }: SpotSubject): SpotTokenQuoteOf {
  const volume24h = quoted.reduce((sum, pair) => sum + (pair.volumeUsd ?? 0), 0);
  return {
    pairs: quoted.length,
    traded: quoted.filter(isTraded).length,
    volume24h,
    rows: quoted.slice(0, SPOT_QUOTE_OF_ROWS).map((pair) => {
      const volume = volumeOf(pair).volume24h;
      return { ...spotPairRef(pair), volume24h: volume, share: volume === null ? null : shareOf(volume, volume24h) };
    }),
  };
}

/** The latest trades of each of the token's pairs as the page lists them. */
export function tokenTrades(model: SpotModel, { market }: SpotSubject, latest: (coin: string) => readonly SpotTrade[]): Array<{ coin: string; trades: SpotTokenTrade[] }> {
  return (market?.pairs ?? []).map((pair) => {
    const quoteUsd = model.quotePrices.get(pair.quote.index) ?? null;
    return {
      coin: pair.coin,
      trades: latest(pair.coin)
        .slice(0, SPOT_LATEST_TRADES_SHOWN)
        .map(({ tid, time, takerSide, px, sz }) => ({ tid, time, side: takerSide, px, sz, valueUsd: tradeValueUsd({ px, sz }, quoteUsd) })),
    };
  });
}

const numberOf = (raw: string | null | undefined): number | null => {
  const value = raw === null || raw === undefined || raw === '' ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
};

export function tokenSupply({ token, market, quoted }: SpotSubject, held: SpotDetails | null): SpotTokenSupply {
  const details = held?.details;
  let circulating: number | null = null;
  let circulatingReason: SpotTokenSupply['circulatingReason'] = 'details_unread';
  let circulatingFrom: SpotTokenSupply['circulatingFrom'] = null;
  if (market) {
    const figures = marketFigures(token, market, market.pairs.length + quoted.length);
    circulating = figures.supply;
    circulatingReason = figures.supplyReason === 'no_context' || figures.supplyReason === 'placeholder_supply' ? figures.supplyReason : null;
    if (circulating !== null) circulatingFrom = 'market';
  } else if (details) {
    const own = numberOf(details.circulatingSupply);
    const placeholder = isPlaceholder(own, token.weiDecimals);
    circulating = placeholder ? null : own;
    circulatingReason = placeholder ? 'placeholder_supply' : own === null ? 'no_context' : null;
    if (circulating !== null) circulatingFrom = 'details';
  }
  const max = numberOf(details?.maxSupply);
  return {
    circulating,
    circulatingReason,
    circulatingFrom,
    max,
    total: numberOf(details?.totalSupply),
    futureEmissions: numberOf(details?.futureEmissions),
    maxSupplyNotSet: max === null ? null : max === 0,
    detailsReadAt: held?.readAt ?? null,
  };
}

/** What the registry holds of the token, or what its details say when the registry has not learnt them yet. */
export const tokenRecord = (token: SpotToken, registry: SpotRegistry | null, held: SpotDetails | null): SpotTokenRecord | undefined =>
  registry?.tokens[token.tokenId] ?? (held ? spotTokenRecordOf(held.details) : undefined);

export function tokenOrigin(
  model: SpotModel,
  { token }: SpotSubject,
  record: SpotTokenRecord | undefined,
  held: SpotDetails | null,
  noDetails: boolean,
  sales: AuctionInfo[] | null,
  now: number
): SpotTokenOrigin {
  const deployer = record?.deployer ?? null;
  const deployedAt = record?.deployedAt ?? null;
  let deployGas = record?.deployGas && record.deployGas > 0 ? record.deployGas : null;
  let paidAt = deployedAt;
  // Details write 0 for slots paid in USDC, before the HYPE auctions: the sale of the slot says what was paid.
  if (deployGas === null && deployer !== null) {
    const sale = matchSpotSales(model, sales ?? []).find((match) => match.token?.index === token.index)?.sale;
    const paid = sale ? Math.abs(Number(sale.deployGas)) : Number.NaN;
    if (sale && paid > 0) {
      deployGas = paid;
      paidAt = sale.time;
    }
  }
  return {
    from: record?.source ?? null,
    deployer,
    deployerReason: deployer ? null : record ? 'no_deployer' : noDetails ? 'no_details' : 'details_unread',
    deployedAt,
    ageDays: record ? newTokenAgeDays(record, now) : null,
    deployGas,
    deployGasUnit: deployGas === null || paidAt === null ? null : paidAt >= SPOT_HYPE_GAS_SINCE_MS ? 'HYPE' : 'USDC',
    genesisAddresses: held?.details.genesisUserCount ?? null,
    feeShare: token.feeShare,
    evmContract: token.evmContract,
    bridged: record ? bridgedOf({ tokens: { [token.tokenId]: record }, withoutDetails: [] }, token) : null,
  };
}
