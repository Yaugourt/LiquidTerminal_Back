/** What the page of one token reads beside the made-up market of `market.ts`: perpetuals, details, books. Every figure is invented. */
import type { PerpContextsCopy } from '../../../src/clients/hyperliquid/perp/perp.copy';
import type { SpotBooksCopy } from '../../../src/contracts/spot/copies';
import { buildSpotModel, type SpotModel } from '../../../src/services/spot/section/spot.model';
import type { TokenDetailsSummary } from '../../../src/services/spot/tokenDetails.service';
import { CONTEXTS, NOW, RAW, READ_AT, UNIT } from './market';

/** The market without its pair quoted in an unpriced token, which makes every block of the market `partial`. */
export const PRICED_RAW = [{ tokens: RAW[0].tokens, universe: RAW[0].universe.filter((pair) => pair.name !== '@9') }, CONTEXTS];
export const pricedModel = (): SpotModel => buildSpotModel(PRICED_RAW as never, READ_AT);

/** BTC for the Unit token, HYPE close to its spot, PURR far from it, NEWT delisted. */
const PERPS: Array<{ name: string; mid: string | null; maxLeverage: number; isDelisted?: boolean }> = [
  { name: 'BTC', mid: '60100', maxLeverage: 40 },
  { name: 'HYPE', mid: '20.2', maxLeverage: 10 },
  { name: 'PURR', mid: '4.0', maxLeverage: 3 },
  { name: 'NEWT', mid: '3.0', maxLeverage: 3, isDelisted: true },
];

export const perpCopy = (at: number | null = NOW - 4_000): PerpContextsCopy =>
  ({
    contexts: [
      { universe: PERPS.map(({ name, maxLeverage, isDelisted }) => ({ name, maxLeverage, ...(isDelisted ? { isDelisted } : {}) })) },
      PERPS.map(({ mid }) => ({ midPx: mid })),
    ],
    at,
  }) as unknown as PerpContextsCopy;

export const details = (over: Partial<TokenDetailsSummary> = {}): TokenDetailsSummary => ({
  name: 'TOKEN',
  maxSupply: '1000000.0',
  totalSupply: '999000.0',
  circulatingSupply: '500.0',
  szDecimals: 2,
  weiDecimals: 8,
  midPx: '1.0',
  markPx: '1.0',
  prevDayPx: '1.0',
  deployer: UNIT,
  deployGas: '1000.0',
  deployTime: '2025-01-05T00:00:00.000',
  seededUsdc: '0.0',
  futureEmissions: '250.0',
  genesisUserCount: 3,
  genesisExistingTokenCount: 0,
  nonCirculatingUserCount: 0,
  ...over,
});

/** A book of one level a side around `mid`, deep enough for the order the section prices. */
export const booksCopy = (mids: Record<string, number>, readAt = NOW - 60_000): SpotBooksCopy => ({
  books: Object.fromEntries(
    Object.entries(mids).map(([coin, mid]) => [coin, { readAt, source: 'hyperliquid' as const, quoteUsd: 1, bids: [[mid * 0.999, 100_000]], asks: [[mid * 1.001, 100_000]] }])
  ),
  failed: {},
});
