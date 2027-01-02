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

/**
 * A category is free text written by each DEX deployer, so one category comes
 * in several spellings. Singular forms are folded into the key the other
 * markets use: `para:AAOI` was listed as `Stock` on 2026-12-07 while 145
 * markets said `Stocks`, and the Overview drew two categories.
 */
const CATEGORY_ALIASES: Readonly<Record<string, string>> = {
  stock: 'stocks',
  index: 'indices',
  commodity: 'commodities',
  rate: 'rates',
};

/** Category key of a HIP-3 market as the screens group it: one key for every case (`FX`, `fx`) and for the singular of a known key (`Stock`, `stocks`). */
export function normalizeCategory(raw: string): string {
  const key = raw.trim().toLowerCase();
  return CATEGORY_ALIASES[key] ?? key;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A cap as Hyperliquid writes it (`"25000000.0"`): finite and not negative, else null. */
function capOf(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** A number Hyperliquid writes as a string (`"0.0000456621"`, `"-0.00727756"`), any sign: finite, else null. */
function finiteOf(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** An address role of a `perpDexs` entry: a name, or `null` when the DEX has nobody in that role. Anything else is not a role. */
function roleOf(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * A list of `[market, value]` pairs of a `perpDexs` entry as a map. A pair that is not a market and a value is left
 * out. `undefined` when the answer has no such list at all, so a field the answer lacks is not written as empty.
 */
function pairsOf(raw: unknown, valueOf: (value: unknown) => number | null): Record<string, number> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const map: Record<string, number> = {};
  for (const pair of raw) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
    const value = valueOf(pair[1]);
    if (value !== null) map[pair[0]] = value;
  }
  return map;
}

/** The sub-deployers of a `perpDexs` entry: `[permission, [address, ...]]` pairs. `undefined` when the answer has no list. */
function subDeployersOf(raw: unknown): NonNullable<CapsCopy['dexes'][string]['subDeployers']> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const entries: NonNullable<CapsCopy['dexes'][string]['subDeployers']> = [];
  for (const pair of raw) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !Array.isArray(pair[1])) continue;
    entries.push({ permission: pair[0], addresses: pair[1].filter((address): address is string => typeof address === 'string' && address !== '') });
  }
  return entries;
}

/**
 * The HIP-3 DEX of a `perpDexs` answer, with their caps in dollars, their roles (deployer, oracle updater, fee
 * recipient, sub-deployers) and their funding fields (multiplier, interest rate and clamp per market). The answer
 * is a list whose first entry is null (the main DEX has no cap in dollars);
 * an entry that is not an object with a name, and a cap that is not a number,
 * are left out. A role or a funding field the entry does not carry is absent from the result, not empty: the only
 * `null` is a role the answer itself gives as `null` (nobody holds it). Throws when the answer is not a list at all.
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
    const parsed: CapsCopy['dexes'][string] = { fullName: typeof entry.fullName === 'string' && entry.fullName !== '' ? entry.fullName : entry.name, caps };
    const optional = {
      deployer: roleOf(entry.deployer),
      oracleUpdater: roleOf(entry.oracleUpdater),
      feeRecipient: roleOf(entry.feeRecipient),
      subDeployers: subDeployersOf(entry.subDeployers),
      fundingMultipliers: pairsOf(entry.assetToFundingMultiplier, capOf),
      fundingInterestRates: pairsOf(entry.assetToFundingInterestRate, finiteOf),
      fundingClamps: pairsOf(entry.assetToFundingClamp, capOf),
    };
    // Only what the answer carried is written: an old-shape answer gives the old-shape entry.
    for (const [key, value] of Object.entries(optional)) if (value !== undefined) Object.assign(parsed, { [key]: value });
    dexes[entry.name] = parsed;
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
 * a pair that is not a market and a cap is left out of the sum. `oiSzCapPerPerp` is a size, not dollars, with a unit
 * that is not settled: it is read apart by `parseSizeCap`, so that this function keeps answering dollars only.
 * Throws on anything else, so the caller can read the same DEX from its fallback.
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

/** `oiSzCapPerPerp` of a `perpDexLimits` answer as the number Hyperliquid wrote (unit not asserted); null when it is missing or not a size. */
export function parseSizeCap(raw: unknown): number | null {
  return isRecord(raw) ? capOf(raw.oiSzCapPerPerp) : null;
}

/** The ceilings of a `perpDexLimits` answer plus the size cap when the answer has one: what the limits copy keeps of a DEX. */
export function parseDexLimitsWithSizeCap(raw: unknown): DexLimits {
  const limits = parseDexLimits(raw);
  const sizeCap = parseSizeCap(raw);
  return sizeCap === null ? limits : { ...limits, szCapPerPerp: sizeCap };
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

/**
 * The view every reader of a category goes through. A copy kept in Redis before
 * a spelling was folded still holds the old key until the next hourly read, so
 * the keys are normalised here as well (the rule is idempotent).
 */
export function categoriesViewOf(copy: CategoriesCopy): CategoriesView {
  const categories = new Map<string, string>();
  for (const [market, category] of Object.entries(copy.categories)) categories.set(market, normalizeCategory(category));
  return { categories, readAt: copy.readAt, sources: ['hyperliquid'] };
}

/** `ok`, or `stale` when a copy read at `readAt` is more than `staleAfterMs` old at `now`. */
export function ageStatus(readAt: number, now: number, staleAfterMs: number): 'ok' | 'stale' {
  return now - readAt > staleAfterMs ? 'stale' : 'ok';
}
