import type { CapsCopy, CategoriesCopy, LimitsCopy, ReferenceSource } from '../../contracts/perps/reference';
import type { PerpsSource } from '../../contracts/perps/status';
import type { CapsInput, CategoriesInput } from '../../types/perps.types';
import { NATIVE_DEX } from './perps.rows';

/*
 * The reference data of the Overview, without any I/O: how Hyperliquid's
 * `perpDexs`, `perpsAtOpenInterestCap`, `perpDexLimits` and `perpCategories`
 * answers become the copies the loops keep, and how a copy becomes what the rows read. The loops
 * (`perps.reference.service.ts`) and the reader only call this.
 */

/** Category key of a HIP-3 market as the screens group it: Hyperliquid writes the same one in several cases (`FX`, `fx`). */
export function normalizeCategory(raw: string): string {
  return raw.trim().toLowerCase();
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A cap as Hyperliquid writes it (`"25000000.0"`): finite and not negative, else null. */
function capOf(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * The HIP-3 DEX of a `perpDexs` answer, with their caps in dollars. The answer
 * is a list whose first entry is null (the main DEX has no cap in dollars);
 * an entry that is not an object with a name, and a cap that is not a number,
 * are left out. Throws when the answer is not a list at all.
 */
export function parsePerpDexs(raw: unknown): CapsCopy['dexes'] {
  if (!Array.isArray(raw)) throw new Error('Unexpected perpDexs payload');
  const dexes: CapsCopy['dexes'] = {};
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name === '') continue;
    const caps: Record<string, number> = {};
    for (const pair of Array.isArray(entry.assetToStreamingOiCap) ? entry.assetToStreamingOiCap : []) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
      const cap = capOf(pair[1]);
      if (cap !== null) caps[pair[0]] = cap;
    }
    dexes[entry.name] = { fullName: typeof entry.fullName === 'string' && entry.fullName !== '' ? entry.fullName : entry.name, caps };
  }
  return dexes;
}

/**
 * The market ids of a `perpsAtOpenInterestCap` answer for one DEX (`native`
 * for the main one). A HIP-3 id comes prefixed (`xyz:AAPL`); a bare name in a
 * DEX's list gets its DEX as prefix. Throws when the answer is not a list.
 */
export function parseAtCap(raw: unknown, dex: string): string[] {
  if (!Array.isArray(raw)) throw new Error('Unexpected perpsAtOpenInterestCap payload');
  const ids = raw.filter((id): id is string => typeof id === 'string' && id !== '').map((id) => (dex === NATIVE_DEX || id.includes(':') ? id : `${dex}:${id}`));
  return [...new Set(ids)];
}

/** What `perpDexLimits` says of one DEX, in dollars, as the limits copy keeps it (without the time of its read). */
export type DexLimits = Omit<LimitsCopy['dexes'][string], 'readAt'>;

/**
 * The ceilings of a `perpDexLimits` answer (`{totalOiCap, oiSzCapPerPerp, maxTransferNtl, coinToOiCap: [[market,
 * cap], ...]}`, every figure a string of dollars, recorded 2026-12-06 on the ten DEX). The DEX cap and the list of
 * market caps must be there (a DEX with no market cap has an empty list); `maxTransferNtl` is null when missing;
 * a pair that is not a market and a cap is left out of the sum. `oiSzCapPerPerp` is a size, not dollars, and the page
 * shows no use of it: it is not kept. Throws on anything else, so the caller can read the same DEX from its fallback.
 */
export function parseDexLimits(raw: unknown): DexLimits {
  if (!isRecord(raw) || !Array.isArray(raw.coinToOiCap)) throw new Error('Unexpected perpDexLimits payload');
  const total = capOf(raw.totalOiCap);
  if (total === null) throw new Error('Unexpected perpDexLimits payload');
  let capSumUsd = 0;
  let marketsWithCap = 0;
  for (const pair of raw.coinToOiCap) {
    const cap = Array.isArray(pair) && typeof pair[0] === 'string' ? capOf(pair[1]) : null;
    if (cap === null) continue;
    capSumUsd += cap;
    marketsWithCap += 1;
  }
  return { totalOiCapUsd: total, maxTransferUsd: capOf(raw.maxTransferNtl), capSumUsd, marketsWithCap };
}

/** What one limits pass read: the DEX it wanted and, for those it could read, their ceilings. */
export interface LimitsPass {
  at: number;
  wanted: readonly string[];
  read: Readonly<Record<string, DexLimits>>;
  sources: ReferenceSource[];
}

/**
 * The copy after a pass. A DEX that was read has the pass time; one whose read failed keeps its previous entry with its
 * own older time, so the copy never says an old ceiling is new; one with no entry at all is listed in `missing`. A DEX
 * the pass no longer wants (its caps are gone) loses its entry.
 */
export function mergeLimitsPass(previous: LimitsCopy | null, pass: LimitsPass): LimitsCopy {
  const dexes: LimitsCopy['dexes'] = {};
  const missing: string[] = [];
  for (const dex of pass.wanted) {
    const entry = pass.read[dex] ? { readAt: pass.at, ...pass.read[dex] } : previous?.dexes[dex];
    if (entry) dexes[dex] = entry;
    else missing.push(dex);
  }
  return { limitsReadAt: pass.at, missing, dexes, sources: pass.sources };
}

/** A limits copy as the Open interest tab reads it, with the time of its oldest read. */
export interface LimitsView {
  /** The oldest read the copy is made of (every DEX has its own). */
  readAt: number;
  dexes: ReadonlyMap<string, LimitsCopy['dexes'][string]>;
  /** DEX that have caps and have no ceiling in the copy. */
  missing: readonly string[];
  sources: PerpsSource[];
}

export function limitsViewOf(copy: LimitsCopy): LimitsView {
  return {
    readAt: Math.min(copy.limitsReadAt, ...Object.values(copy.dexes).map((entry) => entry.readAt)),
    dexes: new Map(Object.entries(copy.dexes)),
    missing: copy.missing,
    sources: [...copy.sources],
  };
}

/**
 * The category of each HIP-3 market of a `perpCategories` answer (a list of
 * `[market, category]` pairs), in lower case. A pair that is not two strings
 * is left out; a market named twice keeps its last category. Throws when the
 * answer is not a list.
 */
export function parseCategories(raw: unknown): Record<string, string> {
  if (!Array.isArray(raw)) throw new Error('Unexpected perpCategories payload');
  const categories: Record<string, string> = {};
  for (const pair of raw) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') continue;
    const key = normalizeCategory(pair[1]);
    if (key !== '') categories[pair[0]] = key;
  }
  return categories;
}

/** What one caps pass read: `perpDexs` and, per DEX, the at-cap list; `null` for a list whose read failed. */
export interface CapsPass {
  at: number;
  dexes: CapsCopy['dexes'];
  atCap: Record<string, string[] | null>;
  sources: ReferenceSource[];
}

/**
 * The copy after a pass. A list that was read replaces the old one with the
 * pass time; a list whose read failed keeps the previous one and its own older
 * time, so the copy never says an old list is new. A DEX that `perpDexs` no
 * longer lists loses its list.
 */
export function mergeCapsPass(previous: CapsCopy | null, pass: CapsPass): CapsCopy {
  const atCap: CapsCopy['atCap'] = {};
  for (const [dex, list] of Object.entries(pass.atCap)) {
    if (dex !== NATIVE_DEX && !(dex in pass.dexes)) continue;
    if (list !== null) atCap[dex] = { readAt: pass.at, markets: list };
    else if (previous?.atCap[dex]) atCap[dex] = previous.atCap[dex];
  }
  return { capsReadAt: pass.at, dexes: pass.dexes, atCap, sources: pass.sources };
}

/** A caps copy as the rows read it, with the time of its oldest read. */
export interface CapsView extends CapsInput {
  /** The oldest read the copy is made of: `perpDexs` or one of the at-cap lists. */
  readAt: number;
  sources: PerpsSource[];
}

export function capsViewOf(copy: CapsCopy): CapsView {
  const caps = new Map<string, number>();
  const fullNames = new Map<string, string>();
  for (const [dex, entry] of Object.entries(copy.dexes)) {
    fullNames.set(dex, entry.fullName);
    for (const [id, cap] of Object.entries(entry.caps)) caps.set(id, cap);
  }
  const atCap = new Set<string>();
  for (const list of Object.values(copy.atCap)) for (const id of list.markets) atCap.add(id);
  return {
    caps,
    fullNames,
    atCap,
    atCapDexes: new Set(Object.keys(copy.atCap)),
    readAt: Math.min(copy.capsReadAt, ...Object.values(copy.atCap).map((list) => list.readAt)),
    sources: [...copy.sources],
  };
}

/** A categories copy as the rows read it, with the time it was read. */
export interface CategoriesView extends CategoriesInput {
  readAt: number;
  sources: PerpsSource[];
}

export function categoriesViewOf(copy: CategoriesCopy): CategoriesView {
  return { categories: new Map(Object.entries(copy.categories)), readAt: copy.readAt, sources: ['hyperliquid'] };
}

/** `ok`, or `stale` when a copy read at `readAt` is more than `staleAfterMs` old at `now`. */
export function ageStatus(readAt: number, now: number, staleAfterMs: number): 'ok' | 'stale' {
  return now - readAt > staleAfterMs ? 'stale' : 'ok';
}
