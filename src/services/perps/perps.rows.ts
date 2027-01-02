import { impactPxsOf, num } from '../hip3/hip3-universe.core';
import type { Hip3UniverseMarket } from '../hip3/hip3-universe.core';
import type { AtCapSummary, CategorySummary, DexSummary, GroupStats, MarketRow, PerpsRows, RankedList } from '../../contracts/perps/market-rows';
import type { CapsInput, CategoriesInput, NativePerpContexts, PerpsRowsInput, PerpsRowsOptions } from '../../types/perps.types';
import { HOUR_MS } from './perps.history';
import { change7d } from './perps.series';
import { wstats, type WeightedSample } from './weighted-stats';

/*
 * The Perpetuals market rows and every figure computed from them, without any
 * I/O: native contexts and the HIP-3 universe in, rows and aggregates out.
 * The routes only pick a copy and call this, so the page's figures all come
 * from one place. Units are listed in `contracts/perps/market-rows.ts`.
 */

/** A market needs this much 24 h volume (dollars) to enter the price moves: smaller ones would lead the list on a few trades. */
export const PRICE_MOVE_FLOOR_USD = 1_000_000;
/** A market needs this much open interest (dollars) to enter the funding lists. */
export const FUNDING_FLOOR_USD = 1_000_000;
/** Length of the gainers, losers, highest and lowest funding lists. */
export const MOVERS_LIST_SIZE = 5;
/** Length of the largest-markets lists. */
export const LARGEST_LIST_SIZE = 10;
/** Funding is paid every hour. */
export const FUNDING_HOURS_PER_YEAR = 24 * 365;
/** The name the per-DEX figures give the main DEX. */
export const NATIVE_DEX = 'native';
/** Category of every native market (the others come from the category read). */
export const NATIVE_CATEGORY = 'crypto';
/** Category of a HIP-3 market the category read has no entry for: a visible bucket, never `crypto` by default. */
export const OTHER_CATEGORY = 'other';
/** What the per-DEX figures call the main DEX, in full. */
export const NATIVE_DEX_FULL_NAME = 'Hyperliquid';

type Group = 'native' | 'hip3';

const hasDex = (row: MarketRow): boolean => row.dex !== null;
const groupOf = (row: MarketRow): Group => (hasDex(row) ? 'hip3' : 'native');

const mul = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a * b);

/** mark / previous day's price - 1; null when either is missing or the previous price is 0. */
function change24h(markPx: number | null, prevDayPx: number | null): number | null {
  if (markPx === null || prevDayPx === null || prevDayPx === 0) return null;
  return markPx / prevDayPx - 1;
}

type Opens = PerpsRowsInput['opens'];

/** The reference reads the rows are completed with. Either is null when its copy is missing. */
interface Reference {
  caps: CapsInput | null;
  categories: CategoriesInput | null;
}

/**
 * A row's cap fields. Without a caps copy all three are null. A native market
 * has no cap in dollars (Hyperliquid publishes none): its `capUsd` and
 * `capUsedPct` stay null, only `atCap` is known. `atCap` is null for a market
 * whose DEX's list was not read, never false by default. The share is the
 * market's open interest now over the cap the copy holds.
 */
function capFields(id: string, dex: string | null, oiUsd: number | null, caps: CapsInput | null): Pick<MarketRow, 'capUsd' | 'capUsedPct' | 'atCap'> {
  if (!caps) return { capUsd: null, capUsedPct: null, atCap: null };
  const capUsd = dex === null ? null : (caps.caps.get(id) ?? null);
  return {
    capUsd,
    capUsedPct: capUsd !== null && capUsd > 0 && oiUsd !== null ? (oiUsd / capUsd) * 100 : null,
    atCap: caps.atCapDexes.has(dex ?? NATIVE_DEX) ? caps.atCap.has(id) : null,
  };
}

/** A HIP-3 market's category: the copy's, `other` when the copy has no entry, null without a copy. */
function hip3Category(id: string, categories: CategoriesInput | null): string | null {
  return categories === null ? null : (categories.categories.get(id) ?? OTHER_CATEGORY);
}

/** The next full UTC hour after `now`: funding is paid every hour, on the hour. */
export function nextPaymentAt(now: number): number {
  return Math.ceil((now + 1) / HOUR_MS) * HOUR_MS;
}

/** The hourly funding rate over a year, in percent. */
export function annualFundingPct(hourlyRate: number | null): number | null {
  return hourlyRate === null ? null : hourlyRate * FUNDING_HOURS_PER_YEAR * 100;
}

/** A row's fields that Hyperliquid's context and the HIP-3 live part both give. */
interface Quote {
  markPx: number | null;
  prevDayPx: number | null;
  volume24hUsd: number | null;
  openInterest: number | null;
  fundingRate: number | null;
  premium: number | null;
  oraclePx: number | null;
  midPx: number | null;
  impactPxs: [number, number] | null;
  dayBaseVlm: number | null;
}

function toRow(
  id: string,
  dex: string | null,
  quote: Quote,
  extras: { maxLeverage: number | null; onlyIsolated: boolean | null; category: string | null; stale: boolean },
  opens: Opens,
  caps: CapsInput | null
): MarketRow {
  const oiUsd = mul(quote.openInterest, quote.markPx);
  return {
    id,
    name: dex === null ? id : id.slice(dex.length + 1),
    dex,
    category: extras.category,
    markPx: quote.markPx,
    prevDayPx: quote.prevDayPx,
    chg24h: change24h(quote.markPx, quote.prevDayPx),
    chg7d: change7d(quote.markPx, opens?.get(id)),
    volume24hUsd: quote.volume24hUsd,
    oiUsd,
    fundingRate: quote.fundingRate,
    fundingYr: annualFundingPct(quote.fundingRate),
    premium: quote.premium,
    oraclePx: quote.oraclePx,
    midPx: quote.midPx,
    impactPxs: quote.impactPxs,
    dayBaseVlm: quote.dayBaseVlm,
    maxLeverage: extras.maxLeverage,
    onlyIsolated: extras.onlyIsolated,
    ...capFields(id, dex, oiUsd, caps),
    stale: extras.stale,
  };
}

/**
 * The tradable native markets: every universe entry that is not delisted.
 * Contexts carry no name, they come in the order of the universe: when the two
 * lists differ in length the contexts cannot be trusted by position and there
 * are no native rows (null), the same rule as the HIP-3 universe's.
 */
function nativeRows(native: NativePerpContexts, opens: Opens, reference: Reference): MarketRow[] | null {
  const [meta, contexts] = native;
  if (meta.universe.length !== contexts.length) return null;
  const rows: MarketRow[] = [];
  meta.universe.forEach((market, index) => {
    if (market.isDelisted === true) return;
    const ctx = contexts[index];
    rows.push(
      toRow(
        market.name,
        null,
        {
          markPx: num(ctx.markPx),
          prevDayPx: num(ctx.prevDayPx),
          volume24hUsd: num(ctx.dayNtlVlm),
          openInterest: num(ctx.openInterest),
          fundingRate: num(ctx.funding),
          premium: num(ctx.premium),
          oraclePx: num(ctx.oraclePx),
          midPx: num(ctx.midPx),
          impactPxs: impactPxsOf(ctx.impactPxs),
          dayBaseVlm: num(ctx.dayBaseVlm),
        },
        {
          maxLeverage: num(market.maxLeverage),
          onlyIsolated: typeof market.onlyIsolated === 'boolean' ? market.onlyIsolated : false,
          category: NATIVE_CATEGORY,
          stale: false,
        },
        opens,
        reference.caps
      )
    );
  });
  return rows;
}

/**
 * One HIP-3 market's quote. Hyperliquid's live part when there is one; the data
 * API's last tour otherwise (no previous price, premium, impact prices or base
 * volume there), which makes the row `stale`. Never a mix of the two: their
 * times differ.
 */
function hip3Quote(market: Hip3UniverseMarket): { quote: Quote; stale: boolean } {
  const { live, reference } = market;
  if (live) {
    return {
      stale: false,
      quote: {
        markPx: live.markPx,
        prevDayPx: live.prevDayPx,
        volume24hUsd: live.volume24hUsd,
        openInterest: live.openInterest,
        fundingRate: live.fundingRate,
        // Absent on a copy written before these fields existed (the copy in Redis lives 15 minutes).
        premium: live.premium ?? null,
        oraclePx: live.oraclePx,
        midPx: live.midPx,
        impactPxs: live.impactPxs ?? null,
        dayBaseVlm: live.dayBaseVlm ?? null,
      },
    };
  }
  return {
    stale: true,
    quote: {
      markPx: reference?.markPx ?? null,
      prevDayPx: null,
      volume24hUsd: reference?.volume24hUsd ?? null,
      openInterest: reference?.openInterest ?? null,
      fundingRate: reference?.fundingRate ?? null,
      premium: null,
      oraclePx: reference?.oraclePx ?? null,
      midPx: null,
      impactPxs: null,
      dayBaseVlm: null,
    },
  };
}

/** The tradable HIP-3 markets: those the universe does not mark as halted. */
function hip3Rows(markets: readonly Hip3UniverseMarket[], opens: Opens, reference: Reference): MarketRow[] {
  const rows: MarketRow[] = [];
  for (const market of markets) {
    if (market.isHalted) continue;
    const { quote, stale } = hip3Quote(market);
    rows.push(
      toRow(
        market.coin,
        market.dex,
        quote,
        { maxLeverage: market.maxLeverage, onlyIsolated: null, category: hip3Category(market.coin, reference.categories), stale },
        opens,
        reference.caps
      )
    );
  }
  return rows;
}

/** The rows of each source; null when that source has no copy (or, for natives, contexts that do not line up). */
export interface BuiltRows {
  native: MarketRow[] | null;
  hip3: MarketRow[] | null;
}

/**
 * One row per tradable market: native markets that are not delisted, then HIP-3
 * markets that are not halted. A market with a missing input still has its row,
 * with that figure null.
 *
 * - open interest in dollars = open interest in base units x mark;
 * - 24 h change = mark / previous day's price - 1;
 * - funding per year = hourly rate x 8,760 x 100 (percent).
 *
 * - 7 d change = mark / open of the first hourly candle of the last 7 days - 1,
 *   from `input.opens` (null for a market with no line, or a line under 6 days);
 *
 * - `capUsd`, `capUsedPct` and `atCap` come from the caps copy (`input.caps`),
 *   the category of a HIP-3 market from the categories copy (`input.categories`);
 *   without a copy they are null, and nothing is guessed.
 */
export function buildMarketRows(input: PerpsRowsInput): BuiltRows {
  const reference: Reference = { caps: input.caps ?? null, categories: input.categories ?? null };
  return {
    native: input.native ? nativeRows(input.native, input.opens, reference) : null,
    hip3: input.hip3 ? hip3Rows(input.hip3.markets, input.opens, reference) : null,
  };
}

/** Sum of the figures that exist; null when none does. Also how many were missing. */
function sumOf(rows: readonly MarketRow[], pick: (row: MarketRow) => number | null): { sum: number | null; missing: number } {
  let sum: number | null = null;
  let missing = 0;
  for (const row of rows) {
    const value = pick(row);
    if (value === null) missing++;
    else sum = (sum ?? 0) + value;
  }
  return { sum, missing };
}

/** `part / whole` as a fraction; null when either is unknown or the whole is zero. */
export function share(part: number | null, whole: number | null): number | null {
  return part === null || whole === null || whole === 0 ? null : part / whole;
}

/** Weighted statistics of one figure over the rows that have both the figure and its weight. */
export function groupStats(rows: readonly MarketRow[], pickValue: (row: MarketRow) => number | null, pickWeight: (row: MarketRow) => number | null): GroupStats {
  const samples: WeightedSample[] = [];
  for (const row of rows) {
    const value = pickValue(row);
    const weight = pickWeight(row);
    if (value !== null && weight !== null) samples.push({ id: row.id, value, weight });
  }
  const stats = wstats(samples);
  return { markets: stats.n, stats };
}

/**
 * Largest first by `pick`; ties go to the larger `tie`, then to the id, so the
 * order never depends on the input order. Rows without the figure are left out.
 */
function ranked(rows: readonly MarketRow[], pick: (row: MarketRow) => number | null, tie: (row: MarketRow) => number | null = () => null): MarketRow[] {
  return rows
    .filter((row) => pick(row) !== null)
    .sort((a, b) => {
      const byValue = (pick(b) as number) - (pick(a) as number);
      if (byValue !== 0) return byValue;
      const byTie = (tie(b) ?? 0) - (tie(a) ?? 0);
      return byTie !== 0 ? byTie : a.id.localeCompare(b.id);
    });
}

/** The markets the sort puts first: the largest open interest, then the id (a row with none goes last). */
export const byOiThenId = (a: { oiUsd: number | null; id: string }, b: { oiUsd: number | null; id: string }): number =>
  (b.oiUsd ?? -1) - (a.oiUsd ?? -1) || a.id.localeCompare(b.id);

/** Whether a row has what the funding figures need: a rate and an open interest to weigh it by. */
export const hasFunding = (row: MarketRow): boolean => row.fundingYr !== null && row.oiUsd !== null;

/**
 * The markets the funding lists draw from: those with a rate and an open interest at or above `floorUsd`,
 * the highest annual funding first (ties go to the larger open interest, then to the id).
 */
export function fundingRanking(rows: readonly MarketRow[], floorUsd: number): MarketRow[] {
  return ranked(
    rows.filter((row) => hasFunding(row) && (row.oiUsd as number) >= floorUsd),
    (row) => row.fundingYr,
    (row) => row.oiUsd
  );
}

function rankedList(rows: readonly MarketRow[], pick: (row: MarketRow) => number | null): RankedList {
  const top = ranked(rows, pick).slice(0, LARGEST_LIST_SIZE);
  const whole = sumOf(rows, pick).sum;
  return {
    rows: top,
    share: share(
      top.reduce((sum, row) => sum + (pick(row) as number), 0),
      whole
    ),
    hip3Count: top.filter(hasDex).length,
  };
}

function dexSummaries(rows: readonly MarketRow[], hip3Volume: number | null, hip3Oi: number | null, caps: CapsInput | null): DexSummary[] {
  const byDex = new Map<string, MarketRow[]>();
  for (const row of rows) {
    const key = row.dex ?? NATIVE_DEX;
    const list = byDex.get(key);
    if (list) list.push(row);
    else byDex.set(key, [row]);
  }
  const summaries = [...byDex].map(([dex, list]): DexSummary => {
    const volumeUsd = sumOf(list, (row) => row.volume24hUsd).sum;
    const oiUsd = sumOf(list, (row) => row.oiUsd).sum;
    const isHip3 = dex !== NATIVE_DEX;
    return {
      dex,
      volumeUsd,
      oiUsd,
      markets: list.length,
      volumeShare: isHip3 ? share(volumeUsd, hip3Volume) : null,
      oiShare: isHip3 ? share(oiUsd, hip3Oi) : null,
      fullName: isHip3 ? (caps?.fullNames.get(dex) ?? null) : NATIVE_DEX_FULL_NAME,
      atCap: caps?.atCapDexes.has(dex) ? list.filter((row) => row.atCap === true).map((row) => row.id) : null,
    };
  });
  return summaries.sort((a, b) => (b.volumeUsd ?? -1) - (a.volumeUsd ?? -1) || a.dex.localeCompare(b.dex));
}

/** Tradable markets at their cap, the one with the most open interest first. Null without a caps copy. */
function atCapSummary(rows: readonly MarketRow[], caps: CapsInput | null): AtCapSummary | null {
  if (!caps) return null;
  const at = ranked(
    rows.filter((row) => row.atCap === true),
    (row) => row.oiUsd ?? 0
  );
  return { count: at.length, markets: at.map((row) => row.id), complete: rows.every((row) => row.atCap !== null) };
}

/**
 * The categories of the tradable markets. A market with no category (null) is
 * not placed, which only happens without a categories copy: then null. The
 * move is the volume-weighted 24 h change of the category's markets at or
 * above the volume floor, with how many they are.
 */
function categorySummaries(
  rows: readonly MarketRow[],
  complete: boolean,
  hasNative: boolean,
  hasHip3: boolean,
  moveFloorUsd: number,
  categories: CategoriesInput | null
): PerpsRows['categories'] {
  if (!categories) return null;
  const byKey = new Map<string, MarketRow[]>();
  for (const row of rows) {
    const key = row.category ?? OTHER_CATEGORY;
    const list = byKey.get(key);
    if (list) list.push(row);
    else byKey.set(key, [row]);
  }
  const volumes = [...byKey.values()].map((list) => sumOf(list, (row) => row.volume24hUsd).sum);
  const total = volumes.reduce<number | null>((sum, volume) => (volume === null ? sum : (sum ?? 0) + volume), null);
  const list = [...byKey].map(([key, members]): CategorySummary => {
    const volumeUsd = sumOf(members, (row) => row.volume24hUsd).sum;
    const moved = members.filter((row) => row.chg24h !== null && row.volume24hUsd !== null && row.volume24hUsd >= moveFloorUsd);
    const stats = groupStats(moved, (row) => row.chg24h, (row) => row.volume24hUsd);
    return {
      key,
      markets: members.length,
      volumeUsd,
      nativeVolumeUsd: hasNative ? (sumOf(members.filter((row) => !hasDex(row)), (row) => row.volume24hUsd).sum ?? 0) : null,
      hip3VolumeUsd: hasHip3 ? (sumOf(members.filter(hasDex), (row) => row.volume24hUsd).sum ?? 0) : null,
      oiUsd: sumOf(members, (row) => row.oiUsd).sum,
      volumeShare: complete ? share(volumeUsd, total) : null,
      move: stats.stats.avg,
      moveMarkets: stats.markets,
    };
  });
  list.sort((a, b) => (b.volumeUsd ?? -1) - (a.volumeUsd ?? -1) || a.key.localeCompare(b.key));
  return { list, unclassified: rows.filter((row) => hasDex(row) && !categories.categories.has(row.id)).length };
}

/**
 * Rows and every figure of the Perpetuals Overview that needs no read of its
 * own. Native and HIP-3 are summed apart and together; a source with no copy
 * makes `complete` false, its parts and every share null, and the figures
 * cover what is there (a native-only share of 100 % would be made up).
 *
 * - volume = sum of the markets' own 24 h volumes, never a both-sides counter;
 * - price moves: markets with 24 h volume of at least the floor and a 24 h
 *   change, weighted by volume;
 * - funding: every market with a funding rate and an open interest, weighted
 *   by open interest in dollars; the highest and lowest lists need the floor;
 * - `wstats` decides, per figure, whether the average or the median leads.
 */
export function buildPerpsRows(input: PerpsRowsInput, options: PerpsRowsOptions = {}): PerpsRows {
  const moveFloorUsd = options.moveFloorUsd ?? PRICE_MOVE_FLOOR_USD;
  const fundingFloorUsd = options.fundingFloorUsd ?? FUNDING_FLOOR_USD;

  const built = buildMarketRows(input);
  const hasNative = built.native !== null;
  const hasHip3 = built.hip3 !== null;
  const native = built.native ?? [];
  const hip3 = built.hip3 ?? [];
  const rows = [...native, ...hip3];
  const complete = hasNative && hasHip3;

  const volume = { native: hasNative ? sumOf(native, (r) => r.volume24hUsd) : null, hip3: hasHip3 ? sumOf(hip3, (r) => r.volume24hUsd) : null };
  const oi = { native: hasNative ? sumOf(native, (r) => r.oiUsd) : null, hip3: hasHip3 ? sumOf(hip3, (r) => r.oiUsd) : null };
  const totalOf = (parts: { native: { sum: number | null } | null; hip3: { sum: number | null } | null }): number | null =>
    complete && parts.native && parts.hip3 && (parts.native.sum !== null || parts.hip3.sum !== null)
      ? (parts.native.sum ?? 0) + (parts.hip3.sum ?? 0)
      : null;
  const volumeTotal = totalOf(volume);
  const oiTotal = totalOf(oi);

  const counts = { native: hasNative ? native.length : null, hip3: hasHip3 ? hip3.length : null };
  const countTotal = complete ? native.length + hip3.length : null;

  // Price moves.
  const hasMove = (row: MarketRow): boolean => row.volume24hUsd !== null && row.chg24h !== null;
  const floored = rows.filter((row) => hasMove(row) && (row.volume24hUsd as number) >= moveFloorUsd);
  const moveStats = (list: readonly MarketRow[]): GroupStats => groupStats(list, (r) => r.chg24h, (r) => r.volume24hUsd);
  const byChange = ranked(floored, (r) => r.chg24h, (r) => r.volume24hUsd);

  // Funding.
  const fundingRows = rows.filter(hasFunding);
  const fundingStats = (list: readonly MarketRow[]): GroupStats => groupStats(list, (r) => r.fundingYr, (r) => r.oiUsd);
  const byFunding = fundingRanking(rows, fundingFloorUsd);
  const fundingRate = (row: MarketRow): number => row.fundingRate as number;

  return {
    sources: { native: hasNative, hip3: hasHip3 },
    complete,
    rows,
    totals: {
      volumeUsd: { total: volumeTotal, native: volume.native?.sum ?? null, hip3: volume.hip3?.sum ?? null },
      oiUsd: { total: oiTotal, native: oi.native?.sum ?? null, hip3: oi.hip3?.sum ?? null },
      markets: { total: countTotal, native: counts.native, hip3: counts.hip3 },
      skipped: {
        volume: (volume.native?.missing ?? 0) + (volume.hip3?.missing ?? 0),
        oi: (oi.native?.missing ?? 0) + (oi.hip3?.missing ?? 0),
      },
    },
    shares: {
      volume: { native: share(volume.native?.sum ?? null, volumeTotal), hip3: share(volume.hip3?.sum ?? null, volumeTotal) },
      oi: { native: share(oi.native?.sum ?? null, oiTotal), hip3: share(oi.hip3?.sum ?? null, oiTotal) },
      markets: { native: share(counts.native, countTotal), hip3: share(counts.hip3, countTotal) },
    },
    byDex: dexSummaries(rows, volume.hip3?.sum ?? null, oi.hip3?.sum ?? null, input.caps ?? null),
    atCap: atCapSummary(rows, input.caps ?? null),
    categories: categorySummaries(rows, complete, hasNative, hasHip3, moveFloorUsd, input.categories ?? null),
    ...haltedFigures(input, hip3),
    moves: {
      floorUsd: moveFloorUsd,
      skipped: rows.filter((row) => !hasMove(row)).length,
      up: floored.filter((r) => (r.chg24h as number) > 0).length,
      down: floored.filter((r) => (r.chg24h as number) < 0).length,
      flat: floored.filter((r) => r.chg24h === 0).length,
      all: moveStats(floored),
      native: moveStats(floored.filter((r) => groupOf(r) === 'native')),
      hip3: moveStats(floored.filter((r) => groupOf(r) === 'hip3')),
      gainers: byChange.slice(0, MOVERS_LIST_SIZE),
      losers: byChange.slice(-MOVERS_LIST_SIZE).reverse(),
    },
    funding: {
      floorUsd: fundingFloorUsd,
      skipped: rows.filter((row) => !hasFunding(row)).length,
      longsPay: rows.filter((r) => r.fundingRate !== null && fundingRate(r) > 0).length,
      shortsPay: rows.filter((r) => r.fundingRate !== null && fundingRate(r) < 0).length,
      atZero: rows.filter((r) => r.fundingRate === 0).length,
      all: fundingStats(fundingRows),
      native: fundingStats(fundingRows.filter((r) => groupOf(r) === 'native')),
      hip3: fundingStats(fundingRows.filter((r) => groupOf(r) === 'hip3')),
      eligible: byFunding.length,
      highest: byFunding.slice(0, MOVERS_LIST_SIZE),
      lowest: byFunding.slice(-MOVERS_LIST_SIZE).reverse(),
    },
    largest: {
      byVolume: rankedList(rows, (r) => r.volume24hUsd),
      byOi: rankedList(rows, (r) => r.oiUsd),
    },
  };
}

/**
 * DEX with no tradable market, and how many markets they hold that are halted.
 * A DEX the universe lists but that has no tradable row is halted. Null
 * without a HIP-3 universe.
 */
function haltedFigures(input: PerpsRowsInput, tradable: readonly MarketRow[]): Pick<PerpsRows, 'haltedDexes' | 'haltedMarkets'> {
  if (!input.hip3) return { haltedDexes: null, haltedMarkets: null };
  const active = new Set(tradable.map((row) => row.dex));
  const known = new Set(input.hip3.dexes.map((entry) => entry.dex));
  for (const market of input.hip3.markets) known.add(market.dex);
  const haltedDexes = [...known].filter((dex) => !active.has(dex)).sort();
  const halted = new Set(haltedDexes);
  const haltedMarkets = input.hip3.markets.filter((market) => market.isHalted && halted.has(market.dex)).length;
  return { haltedDexes, haltedMarkets };
}
