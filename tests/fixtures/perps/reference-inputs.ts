import fixture from './reference-2026-11-21.json';
import { PERPS_CAPS_KEY, PERPS_CATEGORIES_KEY } from '../../../src/constants/perps.cache';
import type { CapsCopy, CategoriesCopy } from '../../../src/contracts/perps/reference';
import { capsViewOf, categoriesViewOf } from '../../../src/services/perps/perps.reference';

/**
 * The reference copies of the mockup's reading of 2026-11-21: what the caps and
 * categories loops would have kept (`capsCopy`, `categoriesCopy`), what the rows
 * read of them (`CAPS`, `CATEGORIES`), and the Redis entries the route tests
 * serve them from (`referenceStoreEntries`). The 175 HIP-3 markets all have a
 * category and a cap; three tradable native markets (and seven delisted ones)
 * are at their cap, no HIP-3 market is.
 */

/** The four active DEX, and the six halted ones (no market, so no cap). */
const DEX_NAMES = fixture.dexNames as Record<string, string>;

export function capsCopy(readAt: number, overrides: Partial<CapsCopy> = {}): CapsCopy {
  const dexes: CapsCopy['dexes'] = {};
  for (const [dex, fullName] of Object.entries(DEX_NAMES)) dexes[dex] = { fullName, caps: {} };
  for (const [id, cap] of Object.entries(fixture.caps as Record<string, number>)) dexes[id.slice(0, id.indexOf(':'))].caps[id] = cap;
  const atCap: CapsCopy['atCap'] = { native: { readAt, markets: fixture.atCapNative } };
  for (const [dex, entry] of Object.entries(dexes)) if (Object.keys(entry.caps).length > 0) atCap[dex] = { readAt, markets: [] };
  return { capsReadAt: readAt, dexes, atCap, sources: ['hypedexer'], ...overrides };
}

export function categoriesCopy(readAt: number): CategoriesCopy {
  return { readAt, categories: fixture.categories as Record<string, string> };
}

export const CAPS_AT = Date.UTC(2026, 10, 21, 9, 36, 0);
export const CAPS = capsViewOf(capsCopy(CAPS_AT));
export const CATEGORIES = categoriesViewOf(categoriesCopy(CAPS_AT - 60_000));

/** The tradable native markets at their cap in the reading. */
export const AT_CAP_TRADABLE: string[] = fixture.atCapNativeTradable;

/** What a request finds in Redis once both loops have run (the key names are the loops' own). */
export function referenceStoreEntries(readAt: number): Array<[string, string]> {
  return [
    [PERPS_CAPS_KEY, JSON.stringify(capsCopy(readAt))],
    [PERPS_CATEGORIES_KEY, JSON.stringify(categoriesCopy(readAt - 60_000))],
  ];
}
