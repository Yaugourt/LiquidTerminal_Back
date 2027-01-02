import { HIP4_DEPLOYER_MAX, HIP4_PROTOCOL } from '../../constants/hip4';
import type { Hip4Deployer } from '../../contracts/hip4/markets';

/*
 * The registries of the HIP-4 section: which deployer names, markets and coins exist, so that a parameter a request
 * invents is refused before any key, copy or query is made from it. And the one way a deployer is resolved: from the
 * registry Hyperliquid lists, never from the `venue` field of a fill (the provider's field is empty on most of the
 * recorded fills and names another deployer on 30 fills of an outcome the registry gives to `out`). Pure: no I/O.
 */

/**
 * The entries of Hyperliquid's deployer registry, in its spelling and its order, without repeats (the first of two
 * entries with the same name stands), at most `HIP4_DEPLOYER_MAX`. `protocol` is never one: it is the owner of the
 * markets that have no deployer, not an entry.
 */
export function hip4DeployerEntries(deployers: readonly Hip4Deployer[]): Hip4Deployer[] {
  const seen = new Set<string>();
  const entries: Hip4Deployer[] = [];
  for (const entry of deployers) {
    const key = entry.venue.toLowerCase();
    if (key === HIP4_PROTOCOL || seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
    if (entries.length === HIP4_DEPLOYER_MAX) break;
  }
  return entries;
}

/** The names of the registry's entries (`hip4DeployerEntries`), in its spelling and its order. */
export function hip4DeployerRegistry(deployers: readonly Hip4Deployer[]): string[] {
  return hip4DeployerEntries(deployers).map((entry) => entry.venue);
}

/**
 * The deployer a name stands for, in the registry's spelling, or null when it is neither an entry nor `protocol`.
 * The case of the name does not matter: this is what a `:venue` of a route is checked with.
 */
export function lookupDeployer(name: string, registry: readonly string[]): string | null {
  const key = name.trim().toLowerCase();
  if (key === HIP4_PROTOCOL) return HIP4_PROTOCOL;
  return registry.find((entry) => entry.toLowerCase() === key) ?? null;
}

/**
 * The deployer of an outcome from its `venue` as Hyperliquid lists it: the registry's spelling of the entry, `protocol`
 * when the outcome has no venue. A venue that markets carry and the registry does not list is kept as it is (never
 * folded into another deployer): the digest then shows it as a row that is not in the registry.
 */
export function resolveDeployer(venue: string | null, registry: readonly string[]): string {
  if (venue === null || venue.trim() === '') return HIP4_PROTOCOL;
  return lookupDeployer(venue, registry) ?? venue.trim();
}

/** What a market identifies as: a question, or an outcome that no question lists. */
export interface Hip4MarketRef {
  kind: 'question' | 'outcome';
  id: number;
}

/**
 * The market a pair `kind` and `id` names, or null when the digest holds no such market. A named or fallback outcome
 * of a question is not a market of its own: asked as an outcome, it resolves to its question. An isolated outcome
 * asked as a question, or a question asked as an outcome, is unknown.
 */
export function hip4MarketRegistry(
  markets: readonly Hip4MarketRef[],
  questionOfOutcome: ReadonlyMap<number, number>
): (kind: Hip4MarketRef['kind'], id: number) => Hip4MarketRef | null {
  const keys = new Set(markets.map((market) => `${market.kind}:${market.id}`));
  return (kind, id) => {
    if (keys.has(`${kind}:${id}`)) return { kind, id };
    const question = kind === 'outcome' ? questionOfOutcome.get(id) : undefined;
    return question !== undefined && keys.has(`question:${question}`) ? { kind: 'question', id: question } : null;
  };
}

/** A side coin of an outcome: `#<10 x outcome + side>`, side 0 or 1. */
export interface Hip4Coin {
  outcome: number;
  side: 0 | 1;
}

/** The outcome and side a coin's name encodes, or null when it is not the name of a side coin. Says nothing about whether the outcome is listed. */
export function decodeHip4Coin(coin: string): Hip4Coin | null {
  const match = /^#(\d{1,12})$/.exec(coin);
  if (!match) return null;
  const encoded = Number(match[1]);
  const side = encoded % 10;
  return side === 0 || side === 1 ? { outcome: Math.floor(encoded / 10), side } : null;
}

/** The outcome and side a coin names, or null when it is not a coin of an outcome in `outcomeIds`. */
export function hip4CoinRegistry(outcomeIds: ReadonlySet<number>): (coin: string) => Hip4Coin | null {
  return (coin) => {
    const decoded = decodeHip4Coin(coin);
    return decoded && outcomeIds.has(decoded.outcome) ? decoded : null;
  };
}

/**
 * The deployer a fill belongs to: the coin gives the outcome (`floor(coin / 10)`), the digest gives the deployer of
 * the outcome. The fill's own `venue` and `deployer` fields are never read. Null when the coin is no coin of a listed
 * outcome (the fill is then counted as unattributed, never given to a guess).
 */
export function deployerOfFill(coin: string, outcomes: ReadonlyMap<number, string>): string | null {
  const decoded = decodeHip4Coin(coin);
  return decoded ? (outcomes.get(decoded.outcome) ?? null) : null;
}
