/**
 * What a TWAP's `coin` says about its market. Spot pairs are "@<pair index>"
 * plus the legacy "PURR/USDC"; HIP-4 outcome markets are "#<n>"; every other
 * coin is a perpetual market (native "BTC", HIP-3 "dex:COIN").
 */

/** A spot pair: "@107" or "PURR/USDC". */
export function isSpotCoin(coin: string): boolean {
  return coin.startsWith('@') || coin.includes('/');
}

/** A perpetual market, native or HIP-3: not a spot pair and not a HIP-4 outcome. */
export function isPerpCoin(coin: string): boolean {
  return !isSpotCoin(coin) && !coin.startsWith('#');
}
