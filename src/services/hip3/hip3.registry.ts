import { HIP3_DEX_MAX } from '../../constants/hip3';

/**
 * The DEX codes a free `:dex` parameter may name, the HIP-3 counterpart of the Perpetuals market registry
 * (`perps.registry.ts`). A request outside this set is refused before any cache key, Redis read or query exists, so
 * the key space of anything keyed by DEX is at most `HIP3_DEX_MAX` codes times a fixed list of windows.
 */
export interface KnownDexes {
  /** DEX known, each counted once however many spellings it has. */
  readonly size: number;
  /** Every code, in the spelling of its first source. */
  readonly codes: readonly string[];
  /** The code `input` names, case does not matter (the data indexer echoes some codes in upper case); null for anything else. */
  resolve(input: string): string | null;
}

/**
 * The known DEX from lists of codes, the first spelling of a code winning, at most `HIP3_DEX_MAX` of them (the
 * first ones: the lists are given in the order of trust). An empty code is no DEX.
 */
export function knownDexes(...lists: ReadonlyArray<Iterable<string>>): KnownDexes {
  const byLower = new Map<string, string>();
  for (const list of lists) {
    for (const code of list) {
      if (code === '' || byLower.size >= HIP3_DEX_MAX) continue;
      const lower = code.toLowerCase();
      if (!byLower.has(lower)) byLower.set(lower, code);
    }
  }
  return { size: byLower.size, codes: [...byLower.values()], resolve: (input) => byLower.get(input.toLowerCase()) ?? null };
}
