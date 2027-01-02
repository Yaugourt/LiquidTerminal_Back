import { SPOT_HYPE_TOKEN_INDEX, SPOT_REMOVED_TOKEN_INDEX, SPOT_USDC_TOKEN_INDEX } from '../../../constants/spot';
import type { SpotPairRef, SpotTokenRef } from '../../../contracts/spot/overview';
import type { AssetContext, SpotContext } from '../../../types/market.types';

/*
 * The spot market as one reading of `spotMetaAndAssetCtxs` gives it, shared by the pages of the Spot section: tokens,
 * pairs, volumes in dollars. A token is keyed by its index or its id, a pair by its coin: names are not unique. Outcome
 * contexts (`#n`) and contexts without a pair are never spot, and the token the site no longer lists is left out with
 * every pair that has it. Pure.
 */

export interface SpotToken {
  index: number;
  /** Lowercase. */
  tokenId: string;
  name: string;
  /** The longer name Hyperliquid gives some tokens ("Unit Bitcoin" for UBTC); null without one. */
  fullName: string | null;
  weiDecimals: number;
  /** The token's contract on HyperEVM, lowercase; null when the venue lists none. */
  evmContract: string | null;
  /** Share of its trading fees that goes to its deployer; null when the reading gives none. */
  feeShare: number | null;
}

export interface SpotPair {
  /** `PURR/USDC` or `@107`: how Hyperliquid names the market. */
  coin: string;
  base: SpotToken;
  quote: SpotToken;
  /** In the quote token; null when there is none. */
  midPx: number | null;
  markPx: number | null;
  prevDayPx: number | null;
  /** 24 h notional in the quote token; null when the pair has no context. */
  volumeQuote: number | null;
  /** The notional in dollars; null when the pair is unpriced (its quote has no price against USDC, or no context). */
  volumeUsd: number | null;
  circulating: number | null;
  total: number | null;
}

/** A token that is the base of at least one pair. */
export interface SpotTokenMarket {
  token: SpotToken;
  /** The most traded first. */
  pairs: SpotPair[];
  /** The priced pairs summed. */
  volumeUsd: number;
  /** Its most traded pair against USDC: where its price and supply are read. */
  usdcPair: SpotPair | null;
}

export interface SpotModel {
  /** When the poller wrote the reading, epoch ms. */
  readAt: number;
  /** Every listed token, by index. */
  tokens: SpotToken[];
  pairs: SpotPair[];
  /** By base token index. */
  markets: Map<number, SpotTokenMarket>;
  /** The markets, the most traded first. */
  ranked: SpotTokenMarket[];
  /** Price against USDC of every quote token that has one (USDC is 1). */
  quotePrices: Map<number, number>;
  volumeUsd: number;
}

/** What the poller's contexts carry beyond the shared type. */
type RawContext = AssetContext & { totalSupply?: string };

const positive = (raw: unknown): number | null => {
  const value = raw === null || raw === undefined || raw === '' ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
};

const amount = (raw: unknown): number | null => {
  const value = raw === null || raw === undefined || raw === '' ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
};

export const spotTokenRef = (token: SpotToken): SpotTokenRef => ({ index: token.index, name: token.name });

export const spotPairRef = (pair: SpotPair): SpotPairRef => ({
  coin: pair.coin,
  name: `${pair.base.name}/${pair.quote.name}`,
  base: spotTokenRef(pair.base),
  quote: spotTokenRef(pair.quote),
});

export const isHypeBase = (pair: SpotPair): boolean => pair.base.index === SPOT_HYPE_TOKEN_INDEX;

/** Traded in the last 24 hours. */
export const isTraded = (pair: SpotPair): boolean => (pair.volumeQuote ?? 0) > 0;

/** A part of a whole, null when the whole is 0. A sum of parts may pass the whole by a rounding: capped at 1. */
export const shareOf = (part: number, whole: number): number | null => (whole > 0 ? Math.min(1, part / whole) : null);

/** A token's volume; null without a market, or when none of its pairs is priced. */
export const marketVolume = (market: SpotTokenMarket | null | undefined): number | null =>
  market && market.pairs.some((pair) => pair.volumeUsd !== null) ? market.volumeUsd : null;

/** The most traded first; an unpriced pair after the priced ones, then by coin so that ties keep one order. */
const byVolume = (a: SpotPair, b: SpotPair): number => (b.volumeUsd ?? -1) - (a.volumeUsd ?? -1) || a.coin.localeCompare(b.coin);

export const pairsByVolume = (model: SpotModel): SpotPair[] => [...model.pairs].sort(byVolume);

function marketsOf(pairs: SpotPair[]): Map<number, SpotTokenMarket> {
  const markets = new Map<number, SpotTokenMarket>();
  for (const pair of [...pairs].sort(byVolume)) {
    let market = markets.get(pair.base.index);
    if (!market) {
      market = { token: pair.base, pairs: [], volumeUsd: 0, usdcPair: null };
      markets.set(pair.base.index, market);
    }
    market.pairs.push(pair);
    market.volumeUsd += pair.volumeUsd ?? 0;
    if (!market.usdcPair && pair.quote.index === SPOT_USDC_TOKEN_INDEX) market.usdcPair = pair;
  }
  return markets;
}

/** The model of one reading `[spotMeta, contexts]` written at `readAt`. */
export function buildSpotModel(raw: [SpotContext, RawContext[]], readAt: number): SpotModel {
  const [meta, contexts] = raw;
  const tokens: SpotToken[] = meta.tokens
    .filter((token) => token.index !== SPOT_REMOVED_TOKEN_INDEX)
    .map((token) => ({
      index: token.index,
      tokenId: token.tokenId.toLowerCase(),
      name: token.name,
      fullName: token.fullName || null,
      weiDecimals: token.weiDecimals,
      evmContract: token.evmContract?.address.toLowerCase() ?? null,
      feeShare: amount(token.deployerTradingFeeShare),
    }))
    .sort((a, b) => a.index - b.index);
  const byIndex = new Map(tokens.map((token) => [token.index, token]));
  const contextByCoin = new Map(contexts.map((context) => [context.coin, context]));

  const pairs: SpotPair[] = [];
  for (const market of meta.universe) {
    const base = byIndex.get(market.tokens[0]);
    const quote = byIndex.get(market.tokens[1]);
    if (!base || !quote) continue;
    const context = contextByCoin.get(market.name);
    pairs.push({
      coin: market.name,
      base,
      quote,
      midPx: positive(context?.midPx),
      markPx: positive(context?.markPx),
      prevDayPx: positive(context?.prevDayPx),
      volumeQuote: amount(context?.dayNtlVlm),
      volumeUsd: null,
      circulating: amount(context?.circulatingSupply),
      total: amount(context?.totalSupply),
    });
  }

  // A quote token is priced on its most traded pair against USDC that has a mid price.
  const quotePrices = new Map<number, number>([[SPOT_USDC_TOKEN_INDEX, 1]]);
  const againstUsdc = pairs.filter((pair) => pair.quote.index === SPOT_USDC_TOKEN_INDEX);
  againstUsdc.sort((a, b) => (b.volumeQuote ?? 0) - (a.volumeQuote ?? 0));
  for (const pair of againstUsdc) {
    if (pair.midPx !== null && !quotePrices.has(pair.base.index)) quotePrices.set(pair.base.index, pair.midPx);
  }
  for (const pair of pairs) {
    const price = quotePrices.get(pair.quote.index);
    if (price !== undefined && pair.volumeQuote !== null) pair.volumeUsd = pair.volumeQuote * price;
  }

  const markets = marketsOf(pairs);
  const ranked = [...markets.values()].sort((a, b) => b.volumeUsd - a.volumeUsd || a.token.index - b.token.index);
  return { readAt, tokens, pairs, markets, ranked, quotePrices, volumeUsd: pairs.reduce((sum, pair) => sum + (pair.volumeUsd ?? 0), 0) };
}
