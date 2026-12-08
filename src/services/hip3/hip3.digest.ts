import { HIP3_DEX_MAX, HIP3_GAP_THRESHOLD_BP } from '../../constants/hip3';
import type { Hip3DexDigest, Hip3Digest, Hip3Fees, Hip3GapStats, Hip3Totals } from '../../contracts/hip3/digest';
import type { MarketRow } from '../../contracts/perps/market-rows';
import { groupStats, NATIVE_DEX, share } from '../perps/perps.rows';
import type { PerpsSnapshot } from '../perps/perps.snapshot.service';
import type { Hip3UniverseMarket } from './hip3-universe.core';
import type { Hip3MetasDex, Hip3MetasView } from './hip3.metas';

/*
 * The HIP-3 digest, without any I/O: what the section knows of each DEX at one moment, worked out from the
 * Perpetuals market snapshot and the copies beside it. The sums, shares and weighted statistics are those of the
 * Perpetuals page (`perps.rows.ts`, `perps.snapshot.service.ts`), read from the snapshot or called, never written
 * a second time: the two sections agree on a figure by construction. What is new here is the part of the HIP-3
 * universe the rows do not carry (halted markets, the data indexer's fees), the growth mode, fee scale and
 * collateral of the shared `allPerpMetas` copy, the rank, and the gap between a market's mark and its oracle.
 */

/** What the digest is made from. */
export interface Hip3DigestInput {
  snapshot: PerpsSnapshot;
  /** Full names of every DEX `perpDexs` lists (the caps copy), for a halted DEX: the snapshot's list only names the active ones. Null without the caps copy. */
  fullNames: ReadonlyMap<string, string> | null;
  /** The shared `allPerpMetas` copy. Null without it: collateral, growth mode and fee scale are null. */
  metas: Hip3MetasView | null;
  /** Spot token names by index. Null without them: a collateral's symbol is null. */
  tokenNames: ReadonlyMap<number, string> | null;
}

/** The digest and the one time it does not carry in its contract: when the data indexer's rows were read. */
export interface Hip3DigestBuild {
  digest: Hip3Digest;
  /** The oldest provider row the fee figures are made of (epoch ms); null when no market has one. */
  feesReadAt: number | null;
}

/* ---- The oracle gap ---- */

/** `(mark - oracle) / oracle`, in basis points, signed; null when either price is missing or the oracle is not above 0. */
export function gapBp(row: Pick<MarketRow, 'markPx' | 'oraclePx'>): number | null {
  if (row.markPx === null || row.oraclePx === null || !(row.oraclePx > 0)) return null;
  return ((row.markPx - row.oraclePx) / row.oraclePx) * 10_000;
}

const absGapBp = (row: MarketRow): number | null => {
  const gap = gapBp(row);
  return gap === null ? null : Math.abs(gap);
};

/** Plain median of a list; null when empty. */
function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * The gap statistics of a group of live markets. The weighted figures are `groupStats` of the absolute gap weighted
 * by open interest: the same average, weighted median and leave-one-out test as every other headline figure of
 * the product. The median beside them is the plain one (every market counts the same).
 */
export function gapStats(rows: readonly MarketRow[]): Hip3GapStats {
  const compared = rows.filter((row) => gapBp(row) !== null);
  let widest: { row: MarketRow; gap: number } | null = null;
  let over = { count: 0, oiUsd: 0 };
  let largest: MarketRow | null = null;
  let oiTotal = 0;
  for (const row of compared) {
    const gap = gapBp(row) as number;
    if (
      widest === null ||
      Math.abs(gap) > Math.abs(widest.gap) ||
      (Math.abs(gap) === Math.abs(widest.gap) && ((row.oiUsd ?? -1) > (widest.row.oiUsd ?? -1) || ((row.oiUsd ?? -1) === (widest.row.oiUsd ?? -1) && row.id < widest.row.id)))
    ) {
      widest = { row, gap };
    }
    if (Math.abs(gap) > HIP3_GAP_THRESHOLD_BP) over = { count: over.count + 1, oiUsd: over.oiUsd + (row.oiUsd ?? 0) };
    if (row.oiUsd !== null) {
      oiTotal += row.oiUsd;
      if (largest === null || row.oiUsd > (largest.oiUsd as number) || (row.oiUsd === largest.oiUsd && row.id < largest.id)) largest = row;
    }
  }
  return {
    markets: rows.length,
    compared: compared.length,
    staleRows: compared.filter((row) => row.stale).length,
    medianBp: median(compared.map((row) => absGapBp(row) as number)),
    weighted: groupStats(compared, absGapBp, (row) => row.oiUsd).stats,
    widest: widest ? { market: widest.row.id, gapBp: widest.gap, oiUsd: widest.row.oiUsd } : null,
    over,
    largestOi: largest && oiTotal > 0 ? { market: largest.id, share: (largest.oiUsd as number) / oiTotal } : null,
  };
}

/* ---- The data indexer's fees ---- */

interface FeeSums {
  usd: number;
  trades: number;
  providerVolumeUsd: number;
  /** Live markets whose provider row exists, and halted markets (0 as a fact). */
  covered: number;
  liveWithRow: number;
  liveWithoutRow: number;
  oldestReadAt: number | null;
}

const emptyFeeSums = (): FeeSums => ({ usd: 0, trades: 0, providerVolumeUsd: 0, covered: 0, liveWithRow: 0, liveWithoutRow: 0, oldestReadAt: null });

/** Adds a market. A halted market counts 0 as a fact; a live market with no provider row counts nothing. A row's own missing figure is 0 for that sum, the market still counted. */
function addFees(sums: FeeSums, market: Hip3UniverseMarket): void {
  if (market.isHalted) {
    sums.covered++;
    return;
  }
  const reference = market.reference;
  if (!reference) {
    sums.liveWithoutRow++;
    return;
  }
  sums.covered++;
  sums.liveWithRow++;
  sums.usd += reference.fees24hUsd ?? 0;
  sums.trades += reference.trades24h ?? 0;
  sums.providerVolumeUsd += reference.volume24hUsd ?? 0;
  sums.oldestReadAt = sums.oldestReadAt === null ? reference.readAt : Math.min(sums.oldestReadAt, reference.readAt);
}

function mergeFeeSums(into: FeeSums, from: FeeSums): void {
  into.usd += from.usd;
  into.trades += from.trades;
  into.providerVolumeUsd += from.providerVolumeUsd;
  into.covered += from.covered;
  into.liveWithRow += from.liveWithRow;
  into.liveWithoutRow += from.liveWithoutRow;
  if (from.oldestReadAt !== null) into.oldestReadAt = into.oldestReadAt === null ? from.oldestReadAt : Math.min(into.oldestReadAt, from.oldestReadAt);
}

/**
 * The fee figures of a group. They are known when the group has no live market (every market is halted, 0 as a
 * fact) or when at least one live market has a provider row; otherwise they were not read and are null, never the
 * 0 of the halted markets beside them.
 */
function feesOf(sums: FeeSums): Hip3Fees {
  const known = sums.liveWithoutRow === 0 || sums.liveWithRow > 0;
  return {
    usd: known ? sums.usd : null,
    trades: known ? sums.trades : null,
    markets: sums.covered,
    providerVolumeUsd: known ? sums.providerVolumeUsd : null,
    rateBp: known && sums.providerVolumeUsd > 0 ? (sums.usd / sums.providerVolumeUsd) * 10_000 : null,
  };
}

/* ---- The digest ---- */

/** Growth mode and fee scale of a DEX's markets from the `allPerpMetas` copy. */
function metasFigures(
  meta: Hip3MetasDex | undefined,
  liveIds: readonly string[],
  listedIds: readonly string[]
): Pick<Hip3DexDigest, 'growth' | 'feeScale'> {
  const basis = liveIds.length > 0 ? 'live' : 'listed';
  const counted = basis === 'live' ? liveIds : listedIds;
  let growth = 0;
  let standard = 0;
  let unknown = 0;
  for (const id of counted) {
    const entry = meta?.markets.get(id);
    if (!entry) unknown++;
    else if (entry.growth) growth++;
    else standard++;
  }
  const scales = listedIds.map((id) => meta?.markets.get(id)?.feeScale ?? null).filter((scale): scale is number => scale !== null);
  return {
    growth: { growth, standard, unknown, share: growth + standard > 0 ? growth / (growth + standard) : null, basis },
    feeScale: {
      min: scales.length > 0 ? Math.min(...scales) : null,
      max: scales.length > 0 ? Math.max(...scales) : null,
      atOne: liveIds.filter((id) => meta?.markets.get(id)?.feeScale === 1).length,
    },
  };
}

const sortedBy = (list: readonly { dex: string; value: number | null }[]): string[] =>
  [...list].sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || a.dex.localeCompare(b.dex)).map((entry) => entry.dex);

/**
 * The digest of a snapshot, or null when the snapshot holds no HIP-3 universe (nothing to say about the DEX).
 *
 * - the DEX are those of the universe, halted ones included; an active DEX has a tradable row, a halted one has none;
 * - volume, open interest, shares and the DEX's full name are the snapshot's `byDex`; a halted DEX has 0 volume and
 *   open interest as facts (its share of the HIP-3 total is then 0, or null when that total is 0 or unknown);
 * - rank 1 is the largest of the active DEX, ties to the code in alphabetical order;
 * - at most `HIP3_DEX_MAX` DEX are listed (ten exist).
 */
export function buildHip3Digest(input: Hip3DigestInput): Hip3DigestBuild | null {
  const { snapshot, fullNames, metas, tokenNames } = input;
  const { perps, universe } = snapshot;
  if (!perps.sources.hip3 || !universe) return null;

  const activeByDex = new Map(perps.byDex.filter((entry) => entry.dex !== NATIVE_DEX).map((entry) => [entry.dex, entry]));
  const rowsByDex = new Map<string, MarketRow[]>();
  for (const row of perps.rows) {
    if (row.dex === null) continue;
    const list = rowsByDex.get(row.dex);
    if (list) list.push(row);
    else rowsByDex.set(row.dex, [row]);
  }
  const marketsByDex = new Map<string, Hip3UniverseMarket[]>();
  for (const market of universe.markets) {
    const list = marketsByDex.get(market.dex);
    if (list) list.push(market);
    else marketsByDex.set(market.dex, [market]);
  }
  const codes = new Set<string>([...universe.dexes.map((entry) => entry.dex), ...marketsByDex.keys(), ...activeByDex.keys()]);

  const hip3Volume = perps.totals.volumeUsd.hip3;
  const hip3Oi = perps.totals.oiUsd.hip3;
  const volumeOrder = sortedBy([...activeByDex].map(([dex, entry]) => ({ dex, value: entry.volumeUsd })));
  const oiOrder = sortedBy([...activeByDex].map(([dex, entry]) => ({ dex, value: entry.oiUsd })));

  const allFees = emptyFeeSums();
  const dexes: Hip3DexDigest[] = [];
  for (const dex of codes) {
    const listed = marketsByDex.get(dex) ?? [];
    const live = rowsByDex.get(dex) ?? [];
    const active = activeByDex.get(dex);
    const sums = emptyFeeSums();
    for (const market of listed) addFees(sums, market);
    mergeFeeSums(allFees, sums);

    const meta = metas?.dexes.get(dex);
    const collateral = meta && meta.collateralToken !== null ? { tokenId: meta.collateralToken, symbol: tokenNames?.get(meta.collateralToken) ?? null } : null;
    dexes.push({
      dex,
      fullName: active?.fullName ?? fullNames?.get(dex) ?? null,
      status: live.length > 0 ? 'active' : 'halted',
      collateral,
      markets: { listed: listed.length, live: live.length, halted: listed.filter((market) => market.isHalted).length },
      volumeUsd: active ? active.volumeUsd : 0,
      oiUsd: active ? active.oiUsd : 0,
      volumeShare: active ? active.volumeShare : share(0, hip3Volume),
      oiShare: active ? active.oiShare : share(0, hip3Oi),
      volumeRank: active ? volumeOrder.indexOf(dex) + 1 : null,
      oiRank: active ? oiOrder.indexOf(dex) + 1 : null,
      fees: feesOf(sums),
      ...(metas
        ? metasFigures(meta, live.map((row) => row.id), listed.map((market) => market.coin))
        : { growth: null, feeScale: null }),
      gap: gapStats(live),
    });
  }
  // Active first by volume (the order the snapshot gives), then the halted by code.
  const rank = (entry: Hip3DexDigest): number => (entry.volumeRank === null ? Number.MAX_SAFE_INTEGER : entry.volumeRank);
  dexes.sort((a, b) => rank(a) - rank(b) || a.dex.localeCompare(b.dex));
  const listedDexes = dexes.slice(0, HIP3_DEX_MAX);

  const liveRows = [...rowsByDex.values()].flat();
  const totals: Hip3Totals = {
    dexes: { active: listedDexes.filter((entry) => entry.status === 'active').length, halted: listedDexes.filter((entry) => entry.status === 'halted').length },
    markets: {
      listed: universe.markets.length,
      live: perps.totals.markets.hip3 ?? liveRows.length,
      halted: universe.markets.filter((market) => market.isHalted).length,
    },
    volumeUsd: hip3Volume,
    oiUsd: hip3Oi,
    native: { volumeUsd: perps.totals.volumeUsd.native, oiUsd: perps.totals.oiUsd.native, marketsLive: perps.totals.markets.native },
    volumeShare: perps.shares.volume.hip3,
    oiShare: perps.shares.oi.hip3,
    fees: feesOf(allFees),
  };
  return { digest: { dexes: listedDexes, totals, gap: gapStats(liveRows) }, feesReadAt: allFees.oldestReadAt };
}
