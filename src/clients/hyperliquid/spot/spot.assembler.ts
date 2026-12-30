import { RETIRED_STABLECOIN_INDEX } from '../../../constants/retired-stablecoin';
import { SpotContext, AssetContext, Market, Token, MarketData } from '../../../types/market.types';
import type { LiveCtx } from '../websocket/asset-ctx.ws.client';
import * as unitTokens from './unit.json';

/** What the spot poller derives from one (meta, contexts) pair. */
export interface SpotAssembly {
  markets: MarketData[];
  tokensWithoutPairs: string[];
}

/** The largest amount a HIP-1 token can hold, in its smallest unit (2^64 - 1, here as a float). */
const LARGEST_SUPPLY_UNITS = 2 ** 64;

/**
 * True when a supply is HIP-1's "no limit" placeholder and not a count of tokens.
 *
 * A deployer whose real stock lives elsewhere mints the largest amount the
 * chain can hold. Hyperliquid reports it as circulating, and when it is not
 * parked on the token's system address no bridge reserve takes it back out:
 * twelve tokenized stocks were worth $23,000B to $134,000B each on 2026-12-07.
 * The 1 % margin covers the few tokens already moved out of the placeholder.
 */
export function isPlaceholderSupply(supply: number, weiDecimals: number): boolean {
  return supply * 10 ** weiDecimals >= LARGEST_SUPPLY_UNITS * 0.99;
}

/**
 * Turns Hyperliquid's `spotMetaAndAssetCtxs` into the rows served by
 * `/market/spot` and the list of tokens that have no pair.
 *
 * The one place that does it: the REST read and the socket-merged contexts both
 * come through here, so Redis gets the same shapes, in the same order, whichever
 * source fed it.
 *
 * @param reserveOf bridge reserve parked on a token's HyperEVM system address
 *   (0 for tokens without one), by tokenId
 */
export function assembleSpot(
  spotContext: SpotContext,
  assetContexts: AssetContext[],
  reserveOf: (tokenId: string) => number
): SpotAssembly {
  const tokenMap = spotContext.tokens.reduce((acc, token) => {
    acc[token.index] = token;
    return acc;
  }, {} as Record<number, Token>);

  // Indexed once instead of a linear `find` per market (first match wins, as before).
  const contextByCoin = new Map<string, AssetContext>();
  for (const ctx of assetContexts) {
    if (!contextByCoin.has(ctx.coin)) contextByCoin.set(ctx.coin, ctx);
  }

  const markets: MarketData[] = spotContext.universe.map((market: Market) => {
    const ctx = contextByCoin.get(market.name);
    if (!ctx) return null;

    const tokenIndex = market.tokens[0];
    // Hyperliquid still lists the retired stablecoin against USDC: the site neither lists it nor counts its volume.
    if (tokenIndex === RETIRED_STABLECOIN_INDEX) return null;
    const token = tokenMap[tokenIndex];
    if (!token) return null;

    const current = Number(ctx.markPx);
    const previous = Number(ctx.prevDayPx);
    const change = previous !== 0 ? Number((((current - previous) / previous) * 100).toFixed(2)) : 0;

    const displayName = unitTokens[token.name as keyof typeof unitTokens] || token.name;
    const logoName = displayName;

    // Hyperliquid counts the bridge reserve parked on a token's HyperEVM
    // system address as circulating (XAUT0 at $770,000B).
    const circulating = Number(ctx.circulatingSupply);
    const bridgeReserve = Math.min(reserveOf(token.tokenId), circulating);
    // What is left can still be the "no limit" placeholder: then nobody knows the supply, and 0 says so.
    const remaining = circulating - bridgeReserve;
    const supply = isPlaceholderSupply(remaining, token.weiDecimals) ? 0 : remaining;

    return {
      name: displayName,
      logo: `https://app.hyperliquid.xyz/coins/${logoName}_USDC.svg`,
      price: current,
      marketCap: current * supply,
      volume: Number(ctx.dayNtlVlm),
      change24h: change,
      liquidity: Number(ctx.midPx),
      supply,
      marketIndex: market.index,
      tokenId: token.tokenId,
      // Not always USDC: 17 of the 330 pairs were quoted in another stablecoin on 2026-10-09. Hyperliquid's own name, as it is.
      quote: tokenMap[market.tokens[1]]?.name ?? 'USDC',
      ...(bridgeReserve > 0 ? { bridgeReserve } : {}),
    };
  }).filter(Boolean) as MarketData[];

  // Trier les marchés par volume décroissant
  markets.sort((a, b) => b.volume - a.volume);

  const pairedTokens = new Set(spotContext.universe.map((market) => market.tokens[0]));
  const tokensWithoutPairs = spotContext.tokens
    .filter(token => !pairedTokens.has(token.index) && token.index !== RETIRED_STABLECOIN_INDEX)
    .map(token => token.name);

  return { markets, tokensWithoutPairs };
}

/**
 * Lays the contexts the socket pushed over the last REST read, by coin.
 *
 * Entries the socket does not cover stay as REST read them: the HIP-4 `#`
 * outcome coins, which the stream does not carry, and coins not subscribed yet.
 * A pushed context older than the REST read (`restAt`) would put older numbers
 * over newer ones, so it is ignored. Neither input is modified; the order and
 * the fields of every entry are the REST ones, the values the freshest.
 */
export function mergeSpotContexts(
  rest: AssetContext[],
  live: ReadonlyMap<string, LiveCtx>,
  restAt: number
): AssetContext[] {
  return rest.map((entry) => {
    const pushed = live.get(entry.coin);
    return pushed && pushed.at > restAt ? ({ ...entry, ...pushed.ctx } as AssetContext) : entry;
  });
}
