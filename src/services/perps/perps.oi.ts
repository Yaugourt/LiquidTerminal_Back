import { PERPS_CAPS_STALE_AFTER_MS, PERPS_CATEGORIES_STALE_AFTER_MS, PERPS_LIMITS_STALE_AFTER_MS } from '../../constants/perps.cache';
import {
  OI_CAP_CLOSEST_SIZE,
  OI_CAP_HALF_PCT,
  OI_CAP_PRESSURE_CLASSES,
  OI_CUMULATIVE_STEPS,
  OI_LABEL_SAMPLED_AFTER_MS,
  OI_MOVERS_LIST_SIZE,
  OI_SAMPLES_ACTIVE_S,
  OI_SAMPLES_MAX_ROWS,
  OI_SAMPLES_STALE_AFTER_PERIODS,
  OI_SAMPLE_TOLERANCE_MS,
  OI_SIZE_CLASSES,
  OI_SPLIT_LIST_SIZE,
  OI_WINDOWS,
  OI_WINDOW_KEYS,
} from '../../constants/perps.oi';
import type { MarketRow, PerpsRows } from '../../contracts/perps/market-rows';
import type {
  OiAtCap,
  OiByCategory,
  OiByDex,
  OiCapRow,
  OiConcentration,
  OiGroup,
  OiGroupChange,
  OiLimits,
  OiMarketRow,
  OiMarkets,
  OiMoverRow,
  OiMovers,
  OiRibbon,
  OiSamples,
  OiSplit,
  OiSplitRow,
  OiSplitWindow,
  OiWindow,
  OiWindowSample,
  PerpsOi,
} from '../../contracts/perps/oi';
import { PERPS_REASON } from '../../contracts/perps/status';
import type { OiSampleRow } from '../../repositories/prisma/perp-market-hourly.repository';
import { block, blockNeedingAll, marketPart, missingPart, ownCopyPart, referencePart, required, type Part } from './perps.overview';
import { HOUR_MS } from './perps.history';
import { FUNDING_FLOOR_USD, NATIVE_CATEGORY, NATIVE_DEX, OTHER_CATEGORY, byOiThenId } from './perps.rows';
import type { LimitsView } from './perps.reference';
import type { PerpsSnapshot } from './perps.snapshot.service';
import type { HistoryFill } from '../../contracts/perps/history-fill';
import { NO_OI_FILL } from './perps.history-fill';

/*
 * The blocks of `GET /perps/oi`, built from one market snapshot and the open interest samples of our hourly
 * table. Pure: no I/O, no clock but the one given. The live figures lean on the rows and totals the Overview
 * is made of (`perps.rows.ts`), so the two pages can never disagree on a total. A figure no input can give is
 * null, a block no input can give is `unavailable`, and a change the table has no sample for is null (a zero
 * would say "nothing moved").
 */

/* ---- The samples: which hours the table is read at, and which one a change looks back to ---- */

/**
 * The hour labels `readOiSamples` reads: around each look-back (an hour, a day, a week before the hour in
 * progress) the two hours before it and the one after, so the usual row and its neighbours are there whichever
 * moment of the hour the answer is built at. The hour in progress is never one of them: its row is the
 * present, not a past to compare with. Oldest first.
 */
export function oiSampleHours(toHour: number): number[] {
  const hours = new Set<number>();
  for (const key of OI_WINDOW_KEYS) {
    const back = toHour - OI_WINDOWS[key].hours * HOUR_MS;
    for (const shift of [-2, -1, 0, 1]) {
      const hour = back + shift * HOUR_MS;
      if (hour < toHour) hours.add(hour);
    }
  }
  return [...hours].sort((a, b) => a - b);
}

/**
 * The samples as the scheduler keeps them: the rows of `readOiSamples` laid out by market over the hours
 * read. `markets` is empty when the table holds no figure at any of them (empty, or not yet a day old at an
 * hour that none of the look-backs reaches).
 */
export function buildOiSamples(rows: readonly OiSampleRow[], toHour: number, readAtMs: number): OiSamples {
  const hours = oiSampleHours(toHour);
  const indexOf = new Map(hours.map((hour, index) => [hour, index]));
  const byMarket = new Map<string, OiSamples['markets'][number]>();
  for (const row of rows.slice(0, OI_SAMPLES_MAX_ROWS)) {
    const index = indexOf.get(row.hourMs);
    if (index === undefined) continue;
    let entry = byMarket.get(row.market);
    if (!entry) {
      entry = { market: row.market, dex: row.dex, oiUsd: hours.map(() => null), oiUnits: hours.map(() => null), markPx: hours.map(() => null) };
      byMarket.set(row.market, entry);
    }
    entry.oiUsd[index] = row.oiUsd;
    entry.oiUnits[index] = row.oiUnits;
    entry.markPx[index] = row.markPx;
  }
  return { readAtMs, toHourMs: toHour, hours, markets: [...byMarket.values()].sort((a, b) => a.market.localeCompare(b.market)) };
}

/** What one window looks back to: the sample, and the open interest each market had at it. */
interface Lookback extends OiWindowSample {
  /** Open interest of each market that has a figure at the sample. Null when the window has no sample. */
  startOi: ReadonlyMap<string, number> | null;
  /** Units and mark price of each market that has both at the sample. Null as `startOi` is. */
  startBooks: ReadonlyMap<string, { units: number; markPx: number }> | null;
}
type Lookbacks = Record<OiWindow, Lookback>;

const NO_SAMPLE: Lookback = { fromHourMs: null, nearest: false, startOi: null, startBooks: null };

/**
 * For each window, the row the change looks back to, for a snapshot taken at `at`. The moment looked back to
 * is `at` minus the window; the row whose sample was read nearest to it is the one whose label plus 55
 * minutes (when a closed hour's row was read) is nearest. When that hour has no row the neighbour on either
 * side is used if it is within 90 minutes (`nearest: true`); with none the window has no sample and every
 * change over it is null.
 */
export function pickLookbacks(samples: OiSamples | null, at: number): Lookbacks {
  const none: Lookbacks = { '1h': NO_SAMPLE, '24h': NO_SAMPLE, '7d': NO_SAMPLE };
  if (!samples || samples.markets.length === 0) return none;
  const present = new Set<number>();
  samples.hours.forEach((hour, index) => {
    if (samples.markets.some((entry) => entry.oiUsd[index] !== null)) present.add(hour);
  });
  const result = { ...none };
  for (const key of OI_WINDOW_KEYS) {
    const target = at - OI_WINDOWS[key].hours * HOUR_MS;
    const usual = Math.round((target - OI_LABEL_SAMPLED_AFTER_MS) / HOUR_MS) * HOUR_MS;
    const offset = (hour: number): number => Math.abs(hour + OI_LABEL_SAMPLED_AFTER_MS - target);
    const picked = [usual, usual - HOUR_MS, usual + HOUR_MS]
      .filter((hour) => present.has(hour) && offset(hour) <= OI_SAMPLE_TOLERANCE_MS)
      // The closest to the moment; on a tie the earlier one, as the Overview's own "vs yesterday" does.
      .sort((a, b) => offset(a) - offset(b) || a - b)[0];
    if (picked === undefined) continue;
    const index = samples.hours.indexOf(picked);
    const startOi = new Map<string, number>();
    const startBooks = new Map<string, { units: number; markPx: number }>();
    for (const entry of samples.markets) {
      const value = entry.oiUsd[index];
      if (value !== null) startOi.set(entry.market, value);
      const units = entry.oiUnits[index];
      const markPx = entry.markPx[index];
      if (units !== null && markPx !== null && markPx > 0) startBooks.set(entry.market, { units, markPx });
    }
    result[key] = { fromHourMs: picked, nearest: picked !== usual, startOi, startBooks };
  }
  return result;
}

/* ---- Live figures, from the snapshot ---- */

const hasDex = (row: MarketRow): boolean => row.dex !== null;
const nativeOf = (rows: readonly MarketRow[]): MarketRow[] => rows.filter((row) => !hasDex(row));
const hip3Of = (rows: readonly MarketRow[]): MarketRow[] => rows.filter(hasDex);

/** Sum of the figures that exist; null when none does. */
function sumOf(rows: readonly MarketRow[], pick: (row: MarketRow) => number | null): number | null {
  let sum: number | null = null;
  for (const row of rows) {
    const value = pick(row);
    if (value !== null) sum = (sum ?? 0) + value;
  }
  return sum;
}

/** `part / whole` as a fraction; null when either is unknown or the whole is zero. */
const shareOf = (part: number | null, whole: number | null): number | null => (part === null || whole === null || whole === 0 ? null : part / whole);

/** 24 h volume over open interest. Null when either is missing or there is no open interest. */
const volumeOverOi = (volumeUsd: number | null, oiUsd: number | null): number | null => (volumeUsd === null || oiUsd === null || oiUsd <= 0 ? null : volumeUsd / oiUsd);

/** The change of the open interest of `rows` since a window's sample, over the markets that have a figure at both ends. */
function groupChange(rows: readonly MarketRow[], lookback: Lookback): OiGroupChange {
  if (!lookback.startOi) return { value: null, markets: 0 };
  let now = 0;
  let then = 0;
  let markets = 0;
  for (const row of rows) {
    const start = lookback.startOi.get(row.id);
    if (row.oiUsd === null || start === undefined) continue;
    now += row.oiUsd;
    then += start;
    markets++;
  }
  return { value: markets > 0 && then > 0 ? now / then - 1 : null, markets };
}

/** One perimeter of the ribbon. `totals` are the Overview's, so the ribbon and the Overview agree on every total. */
function group(rows: readonly MarketRow[], totals: { oiUsd: number | null; volumeUsd: number | null }, share: number | null, lookbacks: Lookbacks, counts = true): OiGroup {
  return {
    markets: counts ? rows.length : null,
    withOi: counts ? rows.filter((row) => row.oiUsd !== null).length : null,
    oiUsd: totals.oiUsd,
    share,
    volumeUsd: totals.volumeUsd,
    volumeOverOi: volumeOverOi(totals.volumeUsd, totals.oiUsd),
    change24h: groupChange(rows, lookbacks['24h']),
    change7d: groupChange(rows, lookbacks['7d']),
  };
}

/** I1. Totals, shares, volume over open interest and the change over 24 h and 7 d, for all markets, the native ones and the HIP-3 ones. */
export function oiRibbon(perps: PerpsRows, lookbacks: Lookbacks): OiRibbon {
  const { totals, shares, sources, complete } = perps;
  const noChange = { '1h': NO_SAMPLE, '24h': NO_SAMPLE, '7d': NO_SAMPLE };
  return {
    // Without both sources a "total" would be one of them: the figures are null and the changes are not made up.
    all: group(perps.rows, { oiUsd: totals.oiUsd.total, volumeUsd: totals.volumeUsd.total }, null, complete ? lookbacks : noChange, complete),
    native: sources.native ? group(nativeOf(perps.rows), { oiUsd: totals.oiUsd.native, volumeUsd: totals.volumeUsd.native }, shares.oi.native, lookbacks) : null,
    hip3: sources.hip3 ? group(hip3Of(perps.rows), { oiUsd: totals.oiUsd.hip3, volumeUsd: totals.volumeUsd.hip3 }, shares.oi.hip3, lookbacks) : null,
    skipped: totals.skipped.oi,
  };
}

/** I2. By DEX, the largest open interest first. */
export function oiByDex(perps: PerpsRows): OiByDex {
  const totalOi = perps.totals.oiUsd.total;
  const rows = perps.byDex
    .map((entry) => ({
      dex: entry.dex,
      fullName: entry.fullName,
      markets: entry.markets,
      oiUsd: entry.oiUsd,
      share: shareOf(entry.oiUsd, totalOi),
      shareOfHip3: entry.oiShare,
      volumeUsd: entry.volumeUsd,
      volumeOverOi: volumeOverOi(entry.volumeUsd, entry.oiUsd),
      atCap: entry.atCap,
    }))
    .sort((a, b) => (b.oiUsd ?? -1) - (a.oiUsd ?? -1) || a.dex.localeCompare(b.dex));
  const hip3Oi = perps.totals.oiUsd.hip3;
  const largest = rows.find((row) => row.dex !== NATIVE_DEX && row.oiUsd !== null && row.oiUsd > 0 && hip3Oi !== null && hip3Oi > 0);
  return {
    rows,
    hip3: perps.sources.hip3 ? { oiUsd: hip3Oi, markets: perps.totals.markets.hip3 } : null,
    activeDexes: perps.sources.hip3 ? perps.byDex.filter((entry) => entry.dex !== NATIVE_DEX).length : null,
    haltedDexes: perps.haltedDexes,
    haltedMarkets: perps.haltedMarkets,
    largestHip3: largest ? { dex: largest.dex, share: (largest.oiUsd as number) / (hip3Oi as number) } : null,
  };
}

/** I3. By category, from the rows (natives are `crypto`, a HIP-3 market with no entry is `other`). Needs the categories copy. */
export function oiByCategory(perps: PerpsRows): OiByCategory {
  const totalOi = perps.totals.oiUsd.total;
  const byKey = new Map<string, MarketRow[]>();
  for (const row of perps.rows) {
    const key = row.category ?? OTHER_CATEGORY;
    const members = byKey.get(key);
    if (members) members.push(row);
    else byKey.set(key, [row]);
  }
  /** The part of a category a source makes: 0 when it has no market there, null when it has markets and no open interest figure, or the source is missing. */
  const part = (members: readonly MarketRow[], available: boolean): number | null => (!available ? null : members.length === 0 ? 0 : sumOf(members, (row) => row.oiUsd));
  const rows = [...byKey]
    .map(([key, members]) => {
      const oiUsd = sumOf(members, (row) => row.oiUsd);
      const volumeUsd = sumOf(members, (row) => row.volume24hUsd);
      return {
        key,
        markets: members.length,
        oiUsd,
        nativeOiUsd: part(nativeOf(members), perps.sources.native),
        hip3OiUsd: part(hip3Of(members), perps.sources.hip3),
        share: perps.complete ? shareOf(oiUsd, totalOi) : null,
        volumeUsd,
        volumeOverOi: volumeOverOi(volumeUsd, oiUsd),
      };
    })
    .sort((a, b) => (b.oiUsd ?? -1) - (a.oiUsd ?? -1) || a.key.localeCompare(b.key));
  const outside = rows.filter((row) => row.key !== NATIVE_CATEGORY);
  const outsideOi = outside.some((row) => row.oiUsd !== null) ? outside.reduce((sum, row) => sum + (row.oiUsd ?? 0), 0) : null;
  const largest = outside.find((row) => row.oiUsd !== null && row.oiUsd > 0);
  return {
    rows,
    unclassified: required(perps.categories).unclassified,
    outsideCrypto: {
      oiUsd: outsideOi,
      share: perps.complete ? shareOf(outsideOi, totalOi) : null,
      largest: largest ? { key: largest.key, oiUsd: largest.oiUsd as number } : null,
    },
  };
}

/** I4. How the open interest is spread over the markets that have a figure. */
export function oiConcentration(perps: PerpsRows): OiConcentration {
  const ranked = perps.rows
    .filter((row) => row.oiUsd !== null)
    .map((row) => ({ id: row.id, oiUsd: row.oiUsd as number, hip3: hasDex(row) }))
    .sort((a, b) => b.oiUsd - a.oiUsd || a.id.localeCompare(b.id));
  const total = ranked.reduce((sum, entry) => sum + entry.oiUsd, 0);
  const frac = (value: number): number | null => (total > 0 ? value / total : null);
  const top = (entry: (typeof ranked)[number] | undefined) => (entry ? { id: entry.id, oiUsd: entry.oiUsd, share: frac(entry.oiUsd) } : null);

  let halfOfTotal: number | null = null;
  if (total > 0) {
    let running = 0;
    for (const [index, entry] of ranked.entries()) {
      running += entry.oiUsd;
      if (running >= total / 2) {
        halfOfTotal = index + 1;
        break;
      }
    }
  }
  const middle = Math.floor(ranked.length / 2);
  const median = ranked.length === 0 ? null : ranked.length % 2 === 1 ? ranked[middle].oiUsd : (ranked[middle - 1].oiUsd + ranked[middle].oiUsd) / 2;
  const cumulative = OI_CUMULATIVE_STEPS.filter((k) => k <= ranked.length).map((k) => {
    const largest = ranked.slice(0, k);
    const oiUsd = largest.reduce((sum, entry) => sum + entry.oiUsd, 0);
    return { k, oiUsd, share: frac(oiUsd), native: largest.filter((entry) => !entry.hip3).length, hip3: largest.filter((entry) => entry.hip3).length };
  });
  const sizeClasses = OI_SIZE_CLASSES.map((cls, index) => {
    const ceiling = index === 0 ? Infinity : OI_SIZE_CLASSES[index - 1].minUsd;
    const members = ranked.filter((entry) => entry.oiUsd >= cls.minUsd && entry.oiUsd < ceiling);
    const oiUsd = members.reduce((sum, entry) => sum + entry.oiUsd, 0);
    return { key: cls.key, minUsd: cls.minUsd, markets: members.length, oiUsd, share: frac(oiUsd) };
  });
  return { markets: ranked.length, totalUsd: total, largest: top(ranked[0]), next: top(ranked[1]), halfOfTotal, median, cumulative, sizeClasses };
}

/** One market of a mover list, or null when it cannot enter: no figure at either end, or under the floor at one of them. */
function moverOf(row: MarketRow, lookback: Lookback): OiMoverRow | null {
  const before = lookback.startOi?.get(row.id);
  if (row.oiUsd === null || before === undefined) return null;
  if (Math.min(row.oiUsd, before) < FUNDING_FLOOR_USD) return null;
  return { id: row.id, name: row.name, dex: row.dex, oiUsd: row.oiUsd, oiBeforeUsd: before, change: row.oiUsd / before - 1, deltaUsd: row.oiUsd - before };
}

/** I5. The largest rises and falls of open interest over 24 h, among markets at or above the floor at both ends (the Overview's funding floor). */
export function oiMovers(perps: PerpsRows, lookback: Lookback): OiMovers {
  const eligible = perps.rows.map((row) => moverOf(row, lookback)).filter((row): row is OiMoverRow => row !== null);
  // The larger market first on a tie, then the id: the order never depends on the input order.
  const tie = (a: OiMoverRow, b: OiMoverRow): number => b.oiUsd - a.oiUsd || a.id.localeCompare(b.id);
  return {
    window: '24h',
    floorUsd: FUNDING_FLOOR_USD,
    eligible: eligible.length,
    up: eligible.filter((row) => row.change > 0).sort((a, b) => b.change - a.change || tie(a, b)).slice(0, OI_MOVERS_LIST_SIZE),
    down: eligible.filter((row) => row.change < 0).sort((a, b) => a.change - b.change || tie(a, b)).slice(0, OI_MOVERS_LIST_SIZE),
  };
}

/** One window of the split; null with no sample. `U1` is the open interest now over the mark `P1`, so `(U1 - U0) x P1` is `oiUsd - U0 x P1`. */
function splitWindow(rows: readonly MarketRow[], lookback: Lookback): OiSplitWindow | null {
  if (!lookback.startBooks) return null;
  const compared: OiSplitRow[] = [];
  let positionsUsd = 0;
  let priceUsd = 0;
  for (const row of rows) {
    const start = lookback.startBooks.get(row.id);
    if (!start || row.oiUsd === null || row.markPx === null || row.markPx <= 0) continue;
    const positions = row.oiUsd - start.units * row.markPx;
    const price = start.units * (row.markPx - start.markPx);
    positionsUsd += positions;
    priceUsd += price;
    compared.push({ id: row.id, name: row.name, dex: row.dex, positionsUsd: positions, priceUsd: price, deltaUsd: positions + price });
  }
  compared.sort((a, b) => Math.abs(b.deltaUsd) - Math.abs(a.deltaUsd) || a.id.localeCompare(b.id));
  return { compared: compared.length, leftOut: rows.length - compared.length, positionsUsd, priceUsd, rows: compared.slice(0, OI_SPLIT_LIST_SIZE) };
}

/** I9. Each market's change of open interest in dollars, split between units opened or closed and the price, over the three windows. */
export function oiSplit(perps: PerpsRows, lookbacks: Lookbacks): OiSplit {
  return { '1h': splitWindow(perps.rows, lookbacks['1h']), '24h': splitWindow(perps.rows, lookbacks['24h']), '7d': splitWindow(perps.rows, lookbacks['7d']) };
}

const capRow = (row: MarketRow): OiCapRow => ({
  id: row.id,
  name: row.name,
  dex: row.dex,
  oiUsd: row.oiUsd,
  capUsd: row.capUsd,
  capUsedPct: row.capUsedPct,
  roomUsd: row.capUsd !== null && row.oiUsd !== null ? Math.max(row.capUsd - row.oiUsd, 0) : null,
  atCap: row.atCap,
});

/** I6. Markets at their cap, the HIP-3 markets closest to theirs, and how the HIP-3 markets spread over classes of cap used. Needs the caps copy. */
export function oiAtCap(perps: PerpsRows): OiAtCap {
  const summary = required(perps.atCap);
  const at = perps.rows.filter((row) => row.atCap === true).sort(byOiThenId);
  const withCap = perps.rows.filter((row) => row.capUsd !== null && row.capUsd > 0);
  const used = withCap.filter((row) => row.capUsedPct !== null);
  const closest = used
    .filter((row) => row.atCap !== true)
    .sort((a, b) => (b.capUsedPct as number) - (a.capUsedPct as number) || byOiThenId(a, b))
    .slice(0, OI_CAP_CLOSEST_SIZE);
  return {
    count: summary.count,
    complete: summary.complete,
    withCap: withCap.length,
    aboveHalf: used.filter((row) => (row.capUsedPct as number) >= OI_CAP_HALF_PCT).length,
    rows: [...at, ...closest].map(capRow),
    pressure: OI_CAP_PRESSURE_CLASSES.map((cls, index) => {
      const ceiling = index === 0 ? Infinity : OI_CAP_PRESSURE_CLASSES[index - 1].minPct;
      const members = used.filter((row) => (row.capUsedPct as number) >= cls.minPct && (row.capUsedPct as number) < ceiling);
      return { key: cls.key, minPct: cls.minPct, markets: members.length, oiUsd: members.reduce((sum, row) => sum + (row.oiUsd ?? 0), 0) };
    }),
  };
}

/** The change of one market since a window's sample: null with no sample, no figure at either end, or an open interest of 0 then. */
function marketChange(row: MarketRow, lookback: Lookback): number | null {
  const before = lookback.startOi?.get(row.id);
  return row.oiUsd === null || before === undefined || before <= 0 ? null : row.oiUsd / before - 1;
}

/** I8. Every tradable market, the largest open interest first. */
export function oiMarkets(perps: PerpsRows, lookbacks: Lookbacks): OiMarkets {
  const totalOi = perps.totals.oiUsd.total;
  return {
    rows: [...perps.rows].sort(byOiThenId).map(
      (row): OiMarketRow => ({
        id: row.id,
        name: row.name,
        dex: row.dex,
        category: row.category,
        oiUsd: row.oiUsd,
        share: perps.complete ? shareOf(row.oiUsd, totalOi) : null,
        volume24hUsd: row.volume24hUsd,
        volumeOverOi: volumeOverOi(row.volume24hUsd, row.oiUsd),
        capUsd: row.capUsd,
        capUsedPct: row.capUsedPct,
        atCap: row.atCap,
        chg1h: marketChange(row, lookbacks['1h']),
        chg24h: marketChange(row, lookbacks['24h']),
        chg7d: marketChange(row, lookbacks['7d']),
      })
    ),
  };
}

/**
 * I7. The ceilings of the DEX the limits copy lists that have a tradable market (a DEX with none holds no open
 * interest and is not on the page), each with its open interest now over its total cap. Without the HIP-3 market
 * copy the open interest is unknown: every row is listed and its usage is null, never 0.
 */
export function oiLimits(perps: PerpsRows | null, limits: LimitsView): OiLimits {
  const active = new Map((perps?.byDex ?? []).map((entry) => [entry.dex, entry]));
  const known = perps?.sources.hip3 === true;
  const rows = [...limits.dexes]
    .filter(([dex]) => !known || active.has(dex))
    .map(([dex, entry]) => {
      const live = active.get(dex);
      const oiUsd = live?.oiUsd ?? null;
      return {
        dex,
        fullName: live?.fullName ?? null,
        totalOiCapUsd: entry.totalOiCapUsd,
        usedPct: oiUsd !== null && entry.totalOiCapUsd > 0 ? (oiUsd / entry.totalOiCapUsd) * 100 : null,
        oiUsd,
        roomUsd: oiUsd !== null ? Math.max(0, entry.totalOiCapUsd - oiUsd) : null,
        capSumUsd: entry.capSumUsd,
        marketsWithCap: entry.marketsWithCap,
        markets: live?.markets ?? null,
        maxTransferUsd: entry.maxTransferUsd,
      };
    })
    .sort((a, b) => (b.usedPct ?? -1) - (a.usedPct ?? -1) || a.dex.localeCompare(b.dex));
  return { rows };
}

/* ---- The answer ---- */

/**
 * The samples as an input of a block: `unavailable` with no copy or an empty table, `stale` after two of their
 * periods.
 */
const samplesPart = (samples: OiSamples | null, now: number): Part =>
  ownCopyPart(samples && { readAtMs: samples.readAtMs, empty: samples.markets.length === 0 }, now, OI_SAMPLES_STALE_AFTER_PERIODS * OI_SAMPLES_ACTIVE_S * 1000, {
    missing: PERPS_REASON.OI_SAMPLES_NO_COPY,
    empty: PERPS_REASON.OI_SAMPLES_WARMING,
    stale: PERPS_REASON.OI_SAMPLES_STALE,
  });

/**
 * The Open interest tab for a snapshot and a pass over the hourly table, either of which may be missing.
 *
 * - `concentration` needs the snapshot alone; `byDex` and `markets` also take the caps copy as an optional
 *   input (`partial` without it, the cap fields null);
 * - `ribbon` and `markets` take the samples as an optional input too: without them every change is null and
 *   the block says why (`partial`); a window no row is near enough to is `partial` with `OI_SAMPLES_WARMING`;
 * - `byCategory` needs the categories copy and `atCap` the caps copy, `movers` the samples (and a 24 h row):
 *   each is `unavailable` without its input, since an empty list would say something that is not known;
 * - `split` needs the samples too: a window with no sample is null in it and the block is `partial`;
 * - `limits` needs the DEX ceilings copy (`unavailable` with `OI_LIMITS_NOT_READ` without one, `stale` past three passes of
 *   its loop) and takes the market list as an optional input (without it every usage is null, `partial`); a DEX that
 *   has caps and no ceiling makes it `partial` too (`OI_LIMITS_DEX_MISSING`).
 */
export function buildOi(snapshot: PerpsSnapshot | null, samples: OiSamples | null, now: number, limits: LimitsView | null = null, historyFill: HistoryFill = NO_OI_FILL): PerpsOi {
  const market = marketPart(snapshot);
  const perps = snapshot?.perps ?? null;
  const caps = referencePart(snapshot?.reference.caps ?? null, now, PERPS_CAPS_STALE_AFTER_MS, { missing: PERPS_REASON.CAPS_NO_COPY, stale: PERPS_REASON.CAPS_STALE });
  const categories = referencePart(snapshot?.reference.categories ?? null, now, PERPS_CATEGORIES_STALE_AFTER_MS, {
    missing: PERPS_REASON.CATEGORIES_NO_COPY,
    stale: PERPS_REASON.CATEGORIES_STALE,
  });
  const ceilings = referencePart(limits && { readAt: limits.readAt, source: limits.sources }, now, PERPS_LIMITS_STALE_AFTER_MS, {
    missing: PERPS_REASON.OI_LIMITS_NOT_READ,
    stale: PERPS_REASON.OI_LIMITS_STALE,
  });
  const history = samplesPart(samples, now);
  // The moment the changes look back from is the snapshot's, so the answer is a function of its inputs and its ETag stands for it.
  const lookbacks = pickLookbacks(samples, snapshot?.updatedAt ?? now);
  /** Windows the table cannot serve yet (while it has samples at all): the blocks that need them are `partial` or `unavailable`. */
  const warming = (windows: readonly OiWindow[]): Part[] =>
    history.status !== 'unavailable' && windows.some((window) => lookbacks[window].fromHourMs === null) ? [missingPart(PERPS_REASON.OI_SAMPLES_WARMING)] : [];

  return {
    updatedAt: snapshot?.updatedAt ?? now,
    seq: snapshot?.seq ?? null,
    windows: {
      '1h': { fromHourMs: lookbacks['1h'].fromHourMs, nearest: lookbacks['1h'].nearest },
      '24h': { fromHourMs: lookbacks['24h'].fromHourMs, nearest: lookbacks['24h'].nearest },
      '7d': { fromHourMs: lookbacks['7d'].fromHourMs, nearest: lookbacks['7d'].nearest },
    },
    ribbon: block([market], () => oiRibbon(required(perps), lookbacks), [history, ...warming(['24h', '7d'])]),
    byDex: block([market], () => oiByDex(required(perps)), [caps]),
    byCategory: blockNeedingAll([market, categories], () => oiByCategory(required(perps))),
    concentration: block([market], () => oiConcentration(required(perps))),
    movers: blockNeedingAll([market, history, ...warming(['24h'])], () => oiMovers(required(perps), lookbacks['24h'])),
    atCap: blockNeedingAll([market, caps], () => oiAtCap(required(perps))),
    limits: block([ceilings], () => oiLimits(perps, required(limits)), [market, ...(limits && limits.missing.length > 0 ? [missingPart(PERPS_REASON.OI_LIMITS_DEX_MISSING)] : [])]),
    markets: block([market], () => oiMarkets(required(perps), lookbacks), [caps, history, ...warming(OI_WINDOW_KEYS)]),
    split: blockNeedingAll([market, history], () => oiSplit(required(perps), lookbacks), warming(OI_WINDOW_KEYS)),
    historyFill,
  };
}
