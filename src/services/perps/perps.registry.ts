import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/**
 * The markets a free `market` or `coin` parameter may name: every tradable market of the
 * current snapshot (native and HIP-3, so the registry grows with the listings) plus the
 * markets the liquidation table saw in the last 30 days (a delisted market still answers).
 * A request outside this set is refused before any cache key or query exists, so the key
 * space of every cache keyed by market is at most this size times a fixed list of windows.
 */
export interface KnownMarkets {
  /** Markets known, each counted once however many spellings it has. */
  readonly size: number;
  /** Whether `coin` is one of the spellings, case included (what the historical routes always matched). */
  has(coin: string): boolean;
  /**
   * The market `input` names, case does not matter (the provider echoes a HIP-3 ticker in upper
   * case): its id in the market list (else the table's), and every spelling the table may hold
   * for it, which is what a query must match.
   */
  resolve(input: string): { market: string; coins: string[] } | null;
}

/** The ids of the tradable markets of a snapshot; none without one. */
export function marketRegistry(snapshot: PerpsSnapshot | null): string[] {
  return snapshot ? snapshot.perps.rows.map((row) => row.id) : [];
}

/** The union of the market list and the markets the table saw. The list's spelling names a market; the table's spelling is kept to query it. */
export function knownMarkets(registryIds: readonly string[], seenCoins: readonly string[]): KnownMarkets {
  const exact = new Set<string>([...registryIds, ...seenCoins]);
  const byLower = new Map<string, { market: string; coins: Set<string> }>();
  for (const id of registryIds) byLower.set(id.toLowerCase(), { market: id, coins: new Set([id]) });
  for (const coin of seenCoins) {
    const known = byLower.get(coin.toLowerCase());
    if (known) known.coins.add(coin);
    else byLower.set(coin.toLowerCase(), { market: coin, coins: new Set([coin]) });
  }
  return {
    size: byLower.size,
    has: (coin) => exact.has(coin),
    resolve: (input) => {
      const known = byLower.get(input.toLowerCase());
      return known ? { market: known.market, coins: [...known.coins] } : null;
    },
  };
}

/**
 * The markets a history route may be asked about: those of the current market snapshot (a copy in RAM or Redis,
 * never an upstream call). Null when there is no snapshot yet, so a route answers "warming" instead of 404.
 */
export async function snapshotKnownMarkets(): Promise<KnownMarkets | null> {
  const snapshot = await PerpsSnapshotService.getInstance().get();
  return snapshot ? knownMarkets(marketRegistry(snapshot), []) : null;
}
