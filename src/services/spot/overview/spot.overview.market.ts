import {
  SPOT_BRIDGE_DEPLOYERS,
  SPOT_HYPE_GAS_SINCE_MS,
  SPOT_LATEST_DEPLOYS,
  SPOT_MOVER_FLOORS_USD,
  SPOT_MOVER_ROWS,
  SPOT_TOP_SHARE_TOKENS,
  SPOT_TOP_TOKENS,
} from '../../../constants/spot';
import type { SpotHolderChecks, SpotRegistry, SpotTokenRecord } from '../../../contracts/spot/copies';
import type { AuctionInfo } from '../../../types/auction.types';
import type { SpotBridged, SpotDeploys, SpotGlance, SpotMover, SpotMovers, SpotQuotes, SpotTokens } from '../../../contracts/spot/overview';
import { isBridged, newTokenAgeDays, spotMarketCap } from '../section/spot.market-cap';
import { isHypeBase, spotPairRef, spotTokenRef, type SpotModel, type SpotPair, type SpotToken, type SpotTokenMarket } from '../section/spot.model';

/*
 * The figures of the Spot Overview made from the market model, the token registry, the holder checks and, for the deploy
 * of a token without details, the sale list. Pure: no I/O, no clock but the one given.
 */

const sum = <T>(list: T[], of: (item: T) => number): number => list.reduce((total, item) => total + of(item), 0);

/** A part of a whole, null when the whole is 0. A sum of parts may pass the whole by a rounding: capped at 1. */
const shareOf = (part: number, whole: number): number | null => (whole > 0 ? Math.min(1, part / whole) : null);

/** A token's volume; null when none of its pairs is priced. */
const marketVolume = (market: SpotTokenMarket | undefined): number | null => (market && market.pairs.some((pair) => pair.volumeUsd !== null) ? market.volumeUsd : null);

const traded = (pair: SpotPair): boolean => (pair.volumeQuote ?? 0) > 0;

export function spotGlance(model: SpotModel): SpotGlance {
  const largest = model.pairs.reduce<SpotPair | null>((best, pair) => ((pair.volumeUsd ?? 0) > (best?.volumeUsd ?? 0) ? pair : best), null);
  const withPair = new Set(model.pairs.flatMap((pair) => [pair.base.index, pair.quote.index]));
  const hype = model.pairs.filter(isHypeBase);
  const hypeVolume = sum(hype, (pair) => pair.volumeUsd ?? 0);
  const top = model.ranked.slice(0, SPOT_TOP_SHARE_TOKENS);
  const topVolume = sum(top, (market) => market.volumeUsd);
  return {
    volume24h: model.volumeUsd,
    largestPair: largest && { ...spotPairRef(largest), volume24h: largest.volumeUsd as number },
    pairs: { total: model.pairs.length, active: model.pairs.filter(traded).length },
    tokens: { total: model.tokens.length, withPair: withPair.size },
    hype: { volume24h: hypeVolume, share: shareOf(hypeVolume, model.volumeUsd), pairs: hype.length },
    top5: { tokens: top.map((market) => spotTokenRef(market.token)), volume24h: topVolume, share: shareOf(topVolume, model.volumeUsd) },
  };
}

type Changed = SpotMover & { up: number };

/** A traded pair as a mover, or null without the two prices of its change. `price` is the mid of its book, else its mark. */
function mover(pair: SpotPair): Changed | null {
  if (!traded(pair) || pair.volumeUsd === null || pair.markPx === null || pair.prevDayPx === null) return null;
  const change24h = pair.markPx / pair.prevDayPx - 1;
  return { ...spotPairRef(pair), price: pair.midPx ?? pair.markPx, change24h, volume24h: pair.volumeUsd, up: Math.sign(change24h) };
}

export function spotMovers(model: SpotModel): SpotMovers {
  const all = model.pairs.map(mover).filter((row): row is Changed => row !== null);
  const rows = (list: Changed[]): SpotMover[] => list.slice(0, SPOT_MOVER_ROWS).map(({ up: _up, ...row }) => row);
  return {
    floors: SPOT_MOVER_FLOORS_USD.map((minVolumeUsd) => {
      const pool = all.filter((row) => row.volume24h >= minVolumeUsd);
      const gainers = pool.filter((row) => row.up > 0).sort((a, b) => b.change24h - a.change24h);
      const losers = pool.filter((row) => row.up < 0).sort((a, b) => a.change24h - b.change24h);
      return {
        minVolumeUsd,
        counted: pool.length,
        up: gainers.length,
        down: losers.length,
        flat: pool.length - gainers.length - losers.length,
        gainers: rows(gainers),
        losers: rows(losers),
      };
    }),
  };
}

export function spotTokens(model: SpotModel, registry: SpotRegistry | null, holders: SpotHolderChecks | null, now: number): SpotTokens {
  const top = model.ranked.slice(0, SPOT_TOP_TOKENS);
  const holderListsUsed: number[] = [];
  let cumulative = 0;
  const rows = top.map((market) => {
    const record = registry?.tokens[market.token.tokenId];
    const check = holders?.tokens[market.token.tokenId];
    const marketCap = spotMarketCap(market.token, market, record, check, now);
    if (check && (marketCap.reason === null || marketCap.reason === 'system_reserve' || marketCap.reason === 'one_holder')) holderListsUsed.push(check.listAt);
    cumulative += market.volumeUsd;
    return {
      token: spotTokenRef(market.token),
      volume24h: market.volumeUsd,
      share: shareOf(market.volumeUsd, model.volumeUsd),
      cumulativeShare: shareOf(cumulative, model.volumeUsd),
      bridged: record ? isBridged(record) : null,
      ageDays: record ? newTokenAgeDays(record, now) : null,
      marketCap,
    };
  });
  return {
    rows,
    volume24h: cumulative,
    share: shareOf(cumulative, model.volumeUsd),
    verifiedCaps: rows.filter((row) => row.marketCap.usd !== null).length,
    holdersReadAt: holderListsUsed.length > 0 ? Math.min(...holderListsUsed) : null,
  };
}

export function spotQuotes(model: SpotModel): SpotQuotes {
  const byQuote = new Map<number, SpotPair[]>();
  for (const pair of model.pairs) {
    const pairs = byQuote.get(pair.quote.index);
    if (pairs) pairs.push(pair);
    else byQuote.set(pair.quote.index, [pair]);
  }
  const rows = [...byQuote.values()].map((pairs) => {
    const volume24h = sum(pairs, (pair) => pair.volumeUsd ?? 0);
    return {
      token: spotTokenRef(pairs[0].quote),
      pairs: pairs.length,
      activePairs: pairs.filter(traded).length,
      volume24h,
      share: shareOf(volume24h, model.volumeUsd),
      priceUsdc: model.quotePrices.get(pairs[0].quote.index) ?? null,
    };
  });
  rows.sort((a, b) => b.volume24h - a.volume24h || b.pairs - a.pairs || a.token.index - b.token.index);
  return { rows, unpricedPairs: model.pairs.filter((pair) => !model.quotePrices.has(pair.quote.index)).length };
}

/** A token the registry holds as without details, while it has no pair: once it has one it is waiting to be read. */
function withoutDetails(model: SpotModel, registry: SpotRegistry): (token: SpotToken) => boolean {
  const asked = new Set(registry.withoutDetails);
  return (token) => !registry.tokens[token.tokenId] && asked.has(token.tokenId) && !model.markets.has(token.index);
}

/** How the listed tokens stand in the registry. */
export function spotRegistryCounts(model: SpotModel, registry: SpotRegistry): { known: number; unread: number; withoutDetails: number } {
  const known = model.tokens.filter((token) => registry.tokens[token.tokenId]).length;
  const without = model.tokens.filter(withoutDetails(model, registry)).length;
  return { known, unread: model.tokens.length - known - without, withoutDetails: without };
}

export function spotBridged(model: SpotModel, registry: SpotRegistry): SpotBridged {
  const bridged = model.tokens.filter((token) => registry.tokens[token.tokenId] && isBridged(registry.tokens[token.tokenId]));
  const markets = bridged.map((token) => model.markets.get(token.index)).filter((market): market is SpotTokenMarket => market !== undefined);
  const volume24h = sum(markets, (market) => market.volumeUsd);
  return {
    tokens: bridged.length,
    activeTokens: markets.filter((market) => market.pairs.some(traded)).length,
    volume24h,
    share: shareOf(volume24h, model.volumeUsd),
    knownDeployers: SPOT_BRIDGE_DEPLOYERS.length,
    deployerUnread: spotRegistryCounts(model, registry).unread,
    withoutDetails: spotRegistryCounts(model, registry).withoutDetails,
  };
}

/** The one sale that names each token beyond doubt: one listed token of that name, one sale of it. */
function saleByName(model: SpotModel, sales: AuctionInfo[]): (token: SpotToken) => AuctionInfo | undefined {
  const tokens = new Map<string, number>();
  for (const token of model.tokens) tokens.set(token.name, (tokens.get(token.name) ?? 0) + 1);
  const named = new Map<string, AuctionInfo[]>();
  for (const sale of sales) named.set(sale.name, [...(named.get(sale.name) ?? []), sale]);
  return (token) => {
    const found = named.get(token.name);
    return tokens.get(token.name) === 1 && found?.length === 1 ? found[0] : undefined;
  };
}

/** What a sale says of a deploy, as the registry would hold it. The list writes HYPE amounts with a minus sign. */
const recordOfSale = (sale: AuctionInfo): Pick<SpotTokenRecord, 'deployer' | 'deployedAt' | 'deployGas'> => ({
  deployer: sale.deployer.toLowerCase(),
  deployedAt: sale.time,
  deployGas: Math.abs(Number(sale.deployGas)),
});

/** The latest deploys; `fromSales` when a row is read from the sale list. */
export function spotDeploys(model: SpotModel, registry: SpotRegistry | null, sales: AuctionInfo[] | null): { data: SpotDeploys; fromSales: boolean } {
  const latest = [...model.tokens].sort((a, b) => b.index - a.index).slice(0, SPOT_LATEST_DEPLOYS);
  const noDetails = registry ? withoutDetails(model, registry) : () => false;
  const saleOf = saleByName(model, sales ?? []);
  let fromSales = false;
  const data = {
    rows: latest.map((token) => {
      const sale = noDetails(token) ? saleOf(token) : undefined;
      if (sale) fromSales = true;
      const record = sale ? recordOfSale(sale) : registry?.tokens[token.tokenId];
      const market = model.markets.get(token.index);
      // Before the HYPE auctions the gas was paid in USDC: not a price in HYPE.
      const paidInHype = record?.deployedAt != null && record.deployedAt >= SPOT_HYPE_GAS_SINCE_MS;
      return {
        token: spotTokenRef(token),
        read: record !== undefined,
        hasPair: market !== undefined,
        paidHype: paidInHype ? record.deployGas : null,
        deployedAt: record?.deployedAt ?? null,
        deployer: record?.deployer ?? null,
        volume24h: marketVolume(market),
      };
    }),
  };
  return { data, fromSales };
}
