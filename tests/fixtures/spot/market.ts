/**
 * A small made-up spot market with one case of each rule: two quote tokens, a quote with no price, the token the site
 * no longer lists, an outcome context, a context without a pair, a bridged token, a new one, a placeholder supply and a
 * token without a pair. Every figure is invented.
 */
import type { SpotHolderCheck, SpotTokenRecord } from '../../../src/contracts/spot/copies';
import { buildSpotModel, type SpotModel } from '../../../src/services/spot/section/spot.model';

export const DAY = 86_400_000;
/** 2026-03-10 12:00 UTC. */
export const NOW = Date.UTC(2026, 2, 10, 12);
export const READ_AT = NOW - 5_000;

export const UNIT = '0xf036a5261406a394bd63eb4df49c464634a66155';

export const tokenId = (index: number): string => `0x${index.toString(16).padStart(32, '0')}`;

const token = (index: number, name: string, weiDecimals = 8) => ({ index, name, weiDecimals, szDecimals: 2, tokenId: tokenId(index), isCanonical: false, evmContract: null, fullName: null });

export const TOKENS = [
  token(0, 'USDC'),
  token(1, 'PURR', 5),
  token(2, 'NEWT'),
  token(3, 'DUST', 6),
  token(150, 'HYPE'),
  token(197, 'UBTC'),
  token(230, 'QUSD'),
  token(360, 'GONE'),
  token(400, 'LONE'),
];

const market = (name: string, base: number, quote: number, index: number) => ({ name, tokens: [base, quote], index, isCanonical: false });

export const UNIVERSE = [
  market('PURR/USDC', 1, 0, 0),
  market('@2', 2, 0, 2),
  market('@3', 3, 0, 3),
  market('@4', 360, 0, 4),
  market('@5', 1, 360, 5),
  market('@9', 1, 3, 9),
  market('@107', 150, 0, 107),
  market('@142', 197, 0, 142),
  market('@207', 150, 230, 207),
  market('@230', 230, 0, 230),
];

export const context = (coin: string, over: Partial<Record<'midPx' | 'markPx' | 'prevDayPx' | 'dayNtlVlm' | 'circulatingSupply' | 'totalSupply', string | null>> = {}) => ({
  coin,
  midPx: '1.0',
  markPx: '1.0',
  prevDayPx: '1.0',
  dayNtlVlm: '0.0',
  circulatingSupply: '1000.0',
  totalSupply: '1000.0',
  ...over,
});

export const CONTEXTS = [
  context('PURR/USDC', { midPx: '2.0', markPx: '2.0', prevDayPx: '1.6', dayNtlVlm: '50000.0', circulatingSupply: '600.0', totalSupply: '600.0' }),
  context('@2', { midPx: '3.0', markPx: '3.0', prevDayPx: '4.0', dayNtlVlm: '200000.0' }),
  // DUST has no mid price, so the pairs quoted in DUST are unpriced; its supply is 2^64 units.
  context('@3', { midPx: null, markPx: '0.1', prevDayPx: '0.1', circulatingSupply: String(2 ** 64 / 1e6), totalSupply: String(2 ** 64 / 1e6) }),
  context('@4', { dayNtlVlm: '999999999.0' }),
  context('@5', { dayNtlVlm: '999999999.0' }),
  context('@9', { dayNtlVlm: '7.0' }),
  context('@107', { midPx: '20.0', markPx: '21.0', prevDayPx: '20.0', dayNtlVlm: '900000.0', circulatingSupply: '300.0', totalSupply: '1000.0' }),
  context('@142', { midPx: '60000.0', markPx: '60000.0', prevDayPx: '60000.0', dayNtlVlm: '400000.0' }),
  context('@207', { midPx: '40.0', markPx: '40.0', prevDayPx: '50.0', dayNtlVlm: '100.0' }),
  context('@230', { midPx: '0.5', markPx: '0.5', prevDayPx: '0.5', dayNtlVlm: '30000.0' }),
  context('#12', { dayNtlVlm: '5000000.0' }),
  context('@999', { dayNtlVlm: '5000000.0' }),
];

export const RAW: [{ tokens: typeof TOKENS; universe: typeof UNIVERSE }, typeof CONTEXTS] = [{ tokens: TOKENS, universe: UNIVERSE }, CONTEXTS];

export const model = (): SpotModel => buildSpotModel(RAW as never, READ_AT);

/** A record as the registry keeps it; a token born at genesis by default. */
export const record = (over: Partial<SpotTokenRecord> = {}): SpotTokenRecord => ({ source: 'details', deployer: null, deployedAt: null, deployGas: null, maxSupply: 1_000_000, ...over });

/** The registry of every token but LONE, not asked yet: UBTC is bridged, NEWT is ten days old. */
export const registry = () => ({
  withoutDetails: [] as string[],
  tokens: Object.fromEntries(
    TOKENS.filter((t) => t.index !== 360 && t.index !== 400).map((t) => {
      if (t.index === 197) return [t.tokenId, record({ deployer: UNIT, deployedAt: NOW - 400 * DAY, deployGas: 1000 })];
      if (t.index === 2) return [t.tokenId, record({ deployer: '0x' + 'a'.repeat(40), deployedAt: NOW - 10 * DAY - 60_000, deployGas: 500 })];
      return [t.tokenId, record()];
    })
  ),
});

export const holderCheck = (over: Partial<SpotHolderCheck> = {}): SpotHolderCheck => ({
  largestShare: 0.2,
  largestHolder: '0x' + 'b'.repeat(40),
  heldOutside: 800,
  systemBalance: 0,
  holders: 1000,
  listAt: NOW - 3_600_000,
  checkedAt: NOW - 60_000,
  ...over,
});

/** `count` pairs against USDC, `@1` the most traded, each with a book to be read. */
export function manyPairs(count: number, volumes: (index: number) => number = (index) => (count + 1 - index) * 1_000): SpotModel {
  const indexes = Array.from({ length: count }, (_, i) => i + 1);
  return buildSpotModel(
    [
      { tokens: [token(0, 'USDC'), ...indexes.map((i) => token(i, `T${i}`))], universe: indexes.map((i) => market(`@${i}`, i, 0, i)) },
      indexes.map((i) => context(`@${i}`, { dayNtlVlm: String(volumes(i)) })),
    ] as never,
    READ_AT
  );
}
