import { COUNTED_SYMBOLS, LEFT_OUT_TOKENS, STABLECOINS, type CountedSymbol, type KnownStablecoin } from '../../constants/stable';
import { optionalFigure } from './stable.numbers';

/* The listed stablecoins and their markets, from the spot poller's copy of `spotMeta` and its contexts. Pure. */

export type ListStatus = 'counted' | 'linkedNotChecked' | 'notLinked';

export interface SpotPair {
  coin: string;
  mid: number | null;
  volumeUsd: number;
}
export interface ListedStablecoin {
  known: KnownStablecoin;
  symbol: string;
  fullName: string | null;
  tokenId: string;
  index: number;
  /** The contract `spotMeta` links the token to; null when it is not linked to HyperEVM. */
  contract: string | null;
  status: ListStatus;
  /** Its pair against USDC. */
  pair: SpotPair | null;
}
/** What is priced in a stablecoin on the spot market. */
export interface QuoteRole {
  pairs: number;
  /** Pairs with a trade in 24 hours. */
  activePairs: number;
  volumeUsd: number;
}
export interface SpotList {
  listed: ListedStablecoin[];
  roles: Record<CountedSymbol, QuoteRole>;
  /** 24 h volume of every spot pair. */
  spotVolumeUsd: number;
}

interface RawMeta {
  tokens: { index: number; name: string; tokenId: string; fullName?: string | null; evmContract?: { address?: string } | null }[];
  universe: { name: string; tokens: number[] }[];
}
interface RawContext {
  coin: string;
  midPx?: string | null;
  markPx?: string | null;
  dayNtlVlm?: string;
}

export function readSpotList(raw: unknown): SpotList {
  const [meta, contexts] = (Array.isArray(raw) ? raw : []) as [RawMeta | undefined, RawContext[] | undefined];
  if (!Array.isArray(meta?.tokens) || !Array.isArray(meta.universe) || !Array.isArray(contexts)) throw new Error('Unexpected spot copy');
  const context = new Map(contexts.map((row) => [row.coin, row]));
  // The id, not the name: anybody can deploy a token with a stablecoin's name.
  const byId = new Map(meta.tokens.map((token) => [token.tokenId, token]));
  const pairs = meta.universe
    .filter(({ tokens }) => !tokens.some((index) => LEFT_OUT_TOKENS.has(index)))
    .map(({ name, tokens: [base, quote] }) => {
      const row = context.get(name);
      // The day's volume is in units of the quote token.
      return { coin: name, base, quote, mid: optionalFigure(row?.midPx), mark: optionalFigure(row?.markPx), volume: optionalFigure(row?.dayNtlVlm) ?? 0 };
    });
  const priceOf = new Map<number, number>([[0, 1]]);
  for (const { base, quote, mid, mark } of pairs) if (quote === 0 && !priceOf.has(base)) priceOf.set(base, mid ?? mark ?? 1);
  const dollars = (pair: (typeof pairs)[number]): number => pair.volume * (priceOf.get(pair.quote) ?? 1);

  const listed = STABLECOINS.flatMap((known): ListedStablecoin[] => {
    const token = byId.get(known.tokenId);
    if (!token) return [];
    const pair = pairs.find(({ base, quote }) => base === known.index && quote === 0);
    const contract = token.evmContract?.address?.toLowerCase() ?? null;
    const counted = (COUNTED_SYMBOLS as readonly string[]).includes(known.symbol);
    return [
      {
        known,
        symbol: known.symbol,
        fullName: token.fullName ?? null,
        tokenId: known.tokenId,
        index: known.index,
        contract,
        status: counted ? 'counted' : contract ? 'linkedNotChecked' : 'notLinked',
        pair: pair ? { coin: pair.coin, mid: pair.mid, volumeUsd: dollars(pair) } : null,
      },
    ];
  });
  const roleOf = (symbol: CountedSymbol): QuoteRole => {
    const { index } = STABLECOINS.find((known) => known.symbol === symbol)!;
    const quoted = pairs.filter((pair) => pair.quote === index);
    return { pairs: quoted.length, activePairs: quoted.filter((pair) => pair.volume > 0).length, volumeUsd: quoted.reduce((sum, pair) => sum + dollars(pair), 0) };
  };
  return {
    listed,
    roles: Object.fromEntries(COUNTED_SYMBOLS.map((symbol) => [symbol, roleOf(symbol)])) as SpotList['roles'],
    spotVolumeUsd: pairs.reduce((sum, pair) => sum + dollars(pair), 0),
  };
}
