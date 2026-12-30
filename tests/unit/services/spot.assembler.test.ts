/** Spot rows: what the assembler makes of a supply that is not a count of tokens. */
import { RETIRED_STABLECOIN_INDEX, RETIRED_STABLECOIN_NAME } from '../../../src/constants/retired-stablecoin';
import { assembleSpot, isPlaceholderSupply } from '../../../src/clients/hyperliquid/spot/spot.assembler';
import type { AssetContext, SpotContext } from '../../../src/types/market.types';

const token = (index: number, name: string, weiDecimals = 8) => ({
  name,
  szDecimals: 2,
  weiDecimals,
  index,
  tokenId: `0x${index}`,
  isCanonical: false,
  evmContract: null,
  fullName: null,
});

const context = (coin: string, circulatingSupply: string): AssetContext =>
  ({ coin, markPx: '100', midPx: '100', prevDayPx: '100', dayNtlVlm: '1', circulatingSupply }) as unknown as AssetContext;

const meta = {
  tokens: [token(0, 'USDC'), token(1, 'REAL'), token(2, 'EQSPY'), token(3, 'PARKED'), token(4, 'SLAY', 6)],
  universe: [
    { name: '@1', tokens: [1, 0], index: 1, isCanonical: false },
    { name: '@2', tokens: [2, 0], index: 2, isCanonical: false },
    { name: '@3', tokens: [3, 0], index: 3, isCanonical: false },
    { name: '@4', tokens: [4, 0], index: 4, isCanonical: false },
  ],
} as unknown as SpotContext;

// Supplies as Hyperliquid reported them on 2026-12-07.
const contexts = [
  context('@1', '1000000'),
  context('@2', '184467440737.092376709'),
  context('@3', '184467440736.9226379395'),
  context('@4', '18446744073707.2890625'),
];

describe('isPlaceholderSupply', () => {
  it('reads the placeholder at the decimals of the token', () => {
    expect(isPlaceholderSupply(184467440737.0955, 8)).toBe(true);
    expect(isPlaceholderSupply(18446744073707.289, 6)).toBe(true);
    expect(isPlaceholderSupply(184467440737.0955, 6)).toBe(false);
  });

  it('leaves a large real supply alone', () => {
    // The largest real supply of the reading: 1e11 tokens at 8 decimals, 54 % of the placeholder.
    expect(isPlaceholderSupply(100_000_000_000, 8)).toBe(false);
    expect(isPlaceholderSupply(0, 8)).toBe(false);
  });
});

describe('assembleSpot', () => {
  const reserveOf = (tokenId: string) => (tokenId === '0x3' ? 184467440000 : 0);
  const { markets } = assembleSpot(meta, contexts, reserveOf);
  const row = (name: string) => markets.find((market) => market.name === name)!;

  it('prices a real supply', () => {
    expect(row('REAL').supply).toBe(1_000_000);
    expect(row('REAL').marketCap).toBe(100_000_000);
  });

  it('gives no supply and no market cap to a placeholder nobody parked', () => {
    expect(row('EQSPY').supply).toBe(0);
    expect(row('EQSPY').marketCap).toBe(0);
    expect(row('SLAY').marketCap).toBe(0);
  });

  it('keeps the supply left once the bridge reserve is taken out', () => {
    expect(row('PARKED').supply).toBeCloseTo(736.92, 1);
    expect(row('PARKED').bridgeReserve).toBe(184467440000);
    expect(row('PARKED').marketCap).toBeCloseTo(73692.26, 0);
  });

  it('leaves out the retired stablecoin, with a pair against USDC or without one, and keeps what is quoted in it', () => {
    const retired = token(RETIRED_STABLECOIN_INDEX, RETIRED_STABLECOIN_NAME);
    const withPair = { tokens: [...meta.tokens, retired], universe: [...meta.universe, { name: '@5', tokens: [RETIRED_STABLECOIN_INDEX, 0], index: 5 }, { name: '@6', tokens: [1, RETIRED_STABLECOIN_INDEX], index: 6 }] } as unknown as SpotContext;
    const listed = assembleSpot(withPair, [...contexts, context('@5', '1000'), context('@6', '1000000')], reserveOf);
    expect(listed.markets.map((market) => market.marketIndex).sort()).toEqual([1, 2, 3, 4, 6]);
    expect(listed.markets.map((market) => market.name)).not.toContain(RETIRED_STABLECOIN_NAME);

    const unpaired = assembleSpot({ ...withPair, universe: meta.universe } as SpotContext, contexts, reserveOf);
    expect(unpaired.tokensWithoutPairs).toEqual(['USDC']);
  });
});
