import fixture from './overview-2026-12-07.json';
import type { CapsCopy } from '../../../src/contracts/perps/reference';
import { PerpsSnapshotService, type PerpsSnapshot, type PerpsSnapshotSources } from '../../../src/services/perps/perps.snapshot.service';
import { assembleUniverse, hip3Dexes, toReference, type KeptReference, type ProviderSnapshotRow } from '../../../src/services/hip3/hip3-universe.core';
import { metasViewOf, type Hip3MetasView } from '../../../src/services/hip3/hip3.metas';
import { capsViewOf, categoriesViewOf, parseAtCap, parseCategories, parsePerpDexs } from '../../../src/services/perps/perps.reference';
import type { AllPerpMetas } from '../../../src/utils/twap-enrichment.util';
import type { Hip3UniverseInput, NativePerpContexts } from '../../../src/types/perps.types';
import type { RawAssetCtx } from '../../../src/clients/hyperliquid/websocket/all-dexs-ctx.ws.client';
import { spotTokenNames } from '../../../src/services/hip3/hip3.collateral';

/**
 * The HIP-3 section's reading of 2026-12-07 turned back into what the services take in. `overview-2026-12-07.json`
 * is a trimmed copy of the recorded Hyperliquid answers (`allPerpMetas`, `metaAndAssetCtxs` of the main DEX and of
 * each HIP-3 DEX, `perpDexs`, `perpsAtOpenInterestCap`, `spotMeta`) and of the data indexer's `/hip3/snapshots`
 * (only the rows that are not halted: a halted market's row is all zeros and the metas already say it is delisted;
 * the two agree on all 157). The Hyperliquid answers were taken between 02:16 and 02:18 UTC, the data indexer's at
 * 03:34 UTC; the fixture stamps every input one reading at `RECORDED_AT`, which is what the services see.
 */

/** The moment the recorded figures are served as of. */
export const RECORDED_AT = Date.UTC(2026, 11, 7, 3, 35, 0);

const f = fixture as unknown as {
  metas: AllPerpMetas;
  native: NativePerpContexts;
  dexCtxs: Record<string, RawAssetCtx[]>;
  provider: ProviderSnapshotRow[];
  perpDexs: unknown;
  atCap: Record<string, unknown>;
  spotTokens: Array<{ index: number; name: string }>;
  categories: unknown;
};

/** `allPerpMetas` as recorded (slot 0 emptied). */
export const RECORDED_METAS: AllPerpMetas = f.metas;
export const RECORDED_NATIVE: NativePerpContexts = f.native;
export const RECORDED_TOKEN_NAMES: ReadonlyMap<number, string> = spotTokenNames([{ tokens: f.spotTokens }, []])!;
/** Every provider row of a market that is not halted: 185 of them. */
export const RECORDED_PROVIDER: ProviderSnapshotRow[] = f.provider;

/** The metas as the digest reads them. */
export const metasView = (readAt: number = RECORDED_AT - 5_000): Hip3MetasView => metasViewOf(RECORDED_METAS, readAt);

/** The HIP-3 universe as the universe loop would hold it: the metas, the provider rows read and Hyperliquid's frame. */
export function recordedUniverse(o: { reference?: boolean; live?: boolean; dropReferenceOf?: string[] } = {}): Hip3UniverseInput & { readAt: number; liveAt: number } {
  const { reference = true, live = true, dropReferenceOf = [] } = o;
  const kept = new Map<string, KeptReference>();
  if (reference) {
    for (const row of RECORDED_PROVIDER) {
      const coin = String(row.coin);
      if (!dropReferenceOf.includes(coin)) kept.set(coin, { reference: toReference(row, RECORDED_AT - 30_000), isHalted: false });
    }
  }
  const dexes = hip3Dexes(RECORDED_METAS);
  const markets = assembleUniverse(dexes, kept, live ? new Map(Object.entries(f.dexCtxs)) : null, RECORDED_AT, 10 * 60_000);
  return { markets, dexes: dexes.map((entry) => ({ dex: entry.dex })), readAt: RECORDED_AT - 30_000, liveAt: RECORDED_AT - 5_000 };
}

/** The caps copy as the reference loop keeps it (the DEX names; the recorded at-cap lists). */
export function recordedCapsCopy(readAt: number = RECORDED_AT - 60_000): CapsCopy {
  const dexes = parsePerpDexs(f.perpDexs);
  const atCap: CapsCopy['atCap'] = {};
  for (const [dex, list] of Object.entries(f.atCap)) atCap[dex] = { readAt, markets: parseAtCap(list, dex) };
  return { capsReadAt: readAt, dexes, atCap, sources: ['hyperliquid'] };
}

/** The categories copy as the reference loop keeps it (`perpCategories` of the recording). */
export const recordedCategories = (readAt: number = RECORDED_AT - 60_000): { readAt: number; categories: Record<string, string> } => ({ readAt, categories: parseCategories(f.categories) });

export interface RecordedOptions {
  native?: boolean;
  /** Serve the categories copy too (the rows then carry their category). Off by default: the Overview does not need it. */
  categories?: boolean;
  hip3?: boolean | { reference?: boolean; live?: boolean; dropReferenceOf?: string[] };
  caps?: boolean;
  now?: number;
  /** Ages the Hyperliquid frames by this many ms. */
  age?: number;
}

/** The recorded reading through the REAL snapshot service: the rows, the totals and the shares are those a request would see. */
export async function recordedSnapshot(o: RecordedOptions = {}): Promise<PerpsSnapshot> {
  const { native = true, hip3 = true, caps = true, categories = false, now = RECORDED_AT, age = 0 } = o;
  const universe = hip3 ? recordedUniverse(typeof hip3 === 'object' ? hip3 : {}) : null;
  const sources: PerpsSnapshotSources = {
    readNative: async () => (native ? { contexts: RECORDED_NATIVE, at: RECORDED_AT - 5_000 - age } : null),
    readHip3: async () => (universe ? { ...universe, liveAt: universe.liveAt - age } : null),
    readReference: async () => ({ caps: caps ? capsViewOf(recordedCapsCopy()) : null, categories: categories ? categoriesViewOf(recordedCategories()) : null, limits: null }),
    now: () => now,
  };
  const snapshot = await new PerpsSnapshotService(sources).get();
  if (!snapshot) throw new Error('the recorded reading gave no snapshot');
  return snapshot;
}
