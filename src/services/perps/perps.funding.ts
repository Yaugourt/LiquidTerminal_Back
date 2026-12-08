import {
  FUNDING_COVERAGE_FLOOR,
  FUNDING_FLIPS_LIST_SIZE,
  FUNDING_FLIP_WINDOWS,
  FUNDING_HISTORY_ACTIVE_S,
  FUNDING_HISTORY_STALE_AFTER_PERIODS,
  FUNDING_LIST_SIZE,
  FUNDING_PAID_TOP,
  FUNDING_PAIR_PRICE_TOLERANCE,
  FUNDING_WINDOWS,
  FUNDING_WINDOW_KEYS,
} from '../../constants/perps.funding';
import { PERPS_CATEGORIES_STALE_AFTER_MS } from '../../constants/perps.cache';
import type {
  FundingAverageCell,
  FundingAverageRow,
  FundingAverages,
  FundingBasis,
  FundingCutRow,
  FundingCuts,
  FundingDigest,
  FundingFlipRow,
  FundingFlips,
  FundingHeadline,
  FundingLists,
  FundingMarketDigest,
  FundingPaid,
  FundingPair,
  FundingPairs,
  FundingWindow,
  FundingWindowDigest,
  PerpsFunding,
} from '../../contracts/perps/funding';
import type { MarketRow, PerpsRows } from '../../contracts/perps/market-rows';
import { PERPS_REASON } from '../../contracts/perps/status';
import { block, blockNeedingAll, marketPart, referencePart, required, type Part } from './perps.overview';
import { ageStatus } from './perps.reference';
import {
  FUNDING_HOURS_PER_YEAR,
  NATIVE_DEX,
  OTHER_CATEGORY,
  annualFundingPct,
  fundingRanking,
  groupStats,
  hasFunding,
  nextPaymentAt,
} from './perps.rows';
import type { PerpsSnapshot } from './perps.snapshot.service';

/*
 * The blocks of `GET /perps/funding`, built from one market snapshot and one pass over our hourly table.
 * Pure: no I/O, no clock but the one given. The live blocks lean on the rows and figures the Overview is
 * made of (`perps.rows.ts`: the weighted statistics, the floor, the ranking, the next payment), so the two
 * pages can never disagree on a rate. A figure no input can give is null, a block no input can give is
 * `unavailable`, and a history figure the table cannot back (under 80 % of the window) is null with its coverage.
 */

const HOURS_PER_DAY = 24;

/** The rows of the markets the sort puts first: the largest open interest, then the id. */
const byOiThenId = (a: { oiUsd: number | null; id: string }, b: { oiUsd: number | null; id: string }): number =>
  (b.oiUsd ?? -1) - (a.oiUsd ?? -1) || a.id.localeCompare(b.id);

/* ---- Live blocks, from the snapshot ---- */

/** F1. Counts, weighted statistics and the effect of the market that moves the average most. */
export function fundingHeadline(perps: PerpsRows, now: number): FundingHeadline {
  const { funding, sources } = perps;
  const withRate = funding.longsPay + funding.shortsPay + funding.atZero;
  const share = (n: number): number | null => (withRate > 0 ? n / withRate : null);
  const { avg, influencer } = funding.all.stats;
  return {
    floorUsd: funding.floorUsd,
    skipped: funding.skipped,
    withRate,
    longsPay: funding.longsPay,
    shortsPay: funding.shortsPay,
    atZero: funding.atZero,
    shares: { longsPay: share(funding.longsPay), shortsPay: share(funding.shortsPay), atZero: share(funding.atZero) },
    all: funding.all,
    native: sources.native ? funding.native : null,
    hip3: sources.hip3 ? funding.hip3 : null,
    effectPts: avg !== null && influencer !== null ? avg - influencer.without : null,
    nextPaymentAt: nextPaymentAt(now),
  };
}

/**
 * F2. The highest and lowest rates among the markets at or above the floor. With fewer than twice the list
 * size of them the two lists share markets, as the Overview's do.
 */
export function fundingLists(perps: PerpsRows): FundingLists {
  const ranking = fundingRanking(perps.rows, perps.funding.floorUsd);
  return {
    floorUsd: perps.funding.floorUsd,
    eligible: ranking.length,
    highest: ranking.slice(0, FUNDING_LIST_SIZE),
    lowest: ranking.slice(-FUNDING_LIST_SIZE).reverse(),
  };
}

/** What the market's open interest pays in a day at its current rate. Positive: longs pay shorts. */
const paidPerDay = (row: MarketRow): number => (row.fundingRate as number) * HOURS_PER_DAY * (row.oiUsd as number);

/** F3. Dollars a day, per market and by side. An approximation (open interest at the mark), and says so. */
export function fundingPaid(perps: PerpsRows): FundingPaid {
  const rows = perps.rows
    .filter(hasFunding)
    .map((row) => ({ id: row.id, usd: paidPerDay(row) }))
    .sort((a, b) => Math.abs(b.usd) - Math.abs(a.usd) || a.id.localeCompare(b.id));
  const positive = rows.filter((row) => row.usd > 0);
  const negative = rows.filter((row) => row.usd < 0);
  const total = rows.reduce((sum, row) => sum + Math.abs(row.usd), 0);
  const top = rows.slice(0, FUNDING_PAID_TOP).reduce((sum, row) => sum + Math.abs(row.usd), 0);
  return {
    approx: true,
    approxReason: 'OI_AT_MARK',
    markets: rows.length,
    longsPayUsd: rows.length === 0 ? null : positive.reduce((sum, row) => sum + row.usd, 0),
    shortsPayUsd: rows.length === 0 ? null : negative.reduce((sum, row) => sum - row.usd, 0),
    largest: rows[0] ?? null,
    topShare: total > 0 ? top / total : null,
    rows,
  };
}

/** A listing that can enter a pair: it has a rate, an open interest and a mark price. */
interface Listing {
  id: string;
  dex: string | null;
  fundingRate: number;
  oiUsd: number;
  markPx: number;
}

function listingOf(row: MarketRow): Listing | null {
  if (row.fundingRate === null || row.oiUsd === null || row.markPx === null || !(row.markPx > 0)) return null;
  return { id: row.id, dex: row.dex, fundingRate: row.fundingRate, oiUsd: row.oiUsd, markPx: row.markPx };
}

const pairSide = (listing: Listing) => ({
  id: listing.id,
  dex: listing.dex,
  fundingRate: listing.fundingRate,
  fundingYr: annualFundingPct(listing.fundingRate) as number,
  oiUsd: listing.oiUsd,
  markPx: listing.markPx,
});

/**
 * F4. The same asset on several venues: markets grouped by ticker (the name without the DEX prefix, upper
 * case). A ticker is one asset only if its listings' mark prices agree to `FUNDING_PAIR_PRICE_TOLERANCE`:
 * a ticker can name two different things (a native token and a stock share share a ticker on the recorded
 * reading), and a funding gap between them would be made up. Those tickers are listed in `rejected`.
 *
 * A pair is the listing with the highest rate against the one with the lowest. When two listings or more
 * have an open interest at or above the floor the pair is chosen among them (`aboveFloor`), else among all.
 */
export function fundingPairs(perps: PerpsRows): FundingPairs {
  const byTicker = new Map<string, Listing[]>();
  for (const row of perps.rows) {
    const listing = listingOf(row);
    if (!listing) continue;
    const ticker = row.name.toUpperCase();
    const list = byTicker.get(ticker);
    if (list) list.push(listing);
    else byTicker.set(ticker, [listing]);
  }

  const floor = perps.funding.floorUsd;
  const rows: FundingPair[] = [];
  const rejected: string[] = [];
  let tickers = 0;
  for (const [ticker, listings] of byTicker) {
    if (listings.length < 2) continue;
    tickers++;
    const prices = listings.map((listing) => listing.markPx);
    if (Math.max(...prices) / Math.min(...prices) - 1 > FUNDING_PAIR_PRICE_TOLERANCE) {
      rejected.push(ticker);
      continue;
    }
    const deep = listings.filter((listing) => listing.oiUsd >= floor);
    const candidates = (deep.length >= 2 ? deep : listings).sort(
      (a, b) => b.fundingRate - a.fundingRate || b.oiUsd - a.oiUsd || a.id.localeCompare(b.id)
    );
    const high = candidates[0];
    const low = candidates[candidates.length - 1];
    const spread = high.fundingRate - low.fundingRate;
    rows.push({
      ticker,
      listings: listings.length,
      high: pairSide(high),
      low: pairSide(low),
      spread,
      gapYr: spread * FUNDING_HOURS_PER_YEAR * 100,
      thinOiUsd: Math.min(high.oiUsd, low.oiUsd),
      aboveFloor: high.oiUsd >= floor && low.oiUsd >= floor,
    });
  }
  rows.sort((a, b) => Number(b.aboveFloor) - Number(a.aboveFloor) || b.spread - a.spread || a.ticker.localeCompare(b.ticker));
  return {
    floorUsd: floor,
    priceTolerance: FUNDING_PAIR_PRICE_TOLERANCE,
    tickers,
    aboveFloor: rows.filter((row) => row.aboveFloor).length,
    rejected: rejected.sort(),
    rows,
  };
}

/** One group of markets as a cut: its size, its open interest, who pays, and the statistics of its annual funding. */
function cutRow(key: string, group: readonly MarketRow[]): FundingCutRow {
  const withOi = group.filter((row) => row.oiUsd !== null);
  return {
    key,
    markets: group.length,
    oiUsd: withOi.length === 0 ? null : withOi.reduce((sum, row) => sum + (row.oiUsd as number), 0),
    longsPay: group.filter((row) => row.fundingRate !== null && row.fundingRate > 0).length,
    shortsPay: group.filter((row) => row.fundingRate !== null && row.fundingRate < 0).length,
    stats: groupStats(group, (row) => row.fundingYr, (row) => row.oiUsd).stats,
  };
}

function cutBy(rows: readonly MarketRow[], keyOf: (row: MarketRow) => string): FundingCutRow[] {
  const groups = new Map<string, MarketRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups]
    .map(([key, group]) => cutRow(key, group))
    .sort((a, b) => (b.oiUsd ?? -1) - (a.oiUsd ?? -1) || a.key.localeCompare(b.key));
}

/** F5. By DEX, and by category when the categories copy exists (without it the HIP-3 markets cannot be placed). */
export function fundingCuts(perps: PerpsRows): FundingCuts {
  return {
    byDex: cutBy(perps.rows, (row) => row.dex ?? NATIVE_DEX),
    byCategory: perps.categories === null ? null : cutBy(perps.rows, (row) => row.category ?? OTHER_CATEGORY),
  };
}

/* ---- History blocks, from the hourly table ---- */

/** `paid` when every hour was paid, `sampled` when none was, `mixed` otherwise; null with no hour. */
function basisOf(paidHours: number, hours: number): FundingBasis | null {
  if (hours <= 0) return null;
  if (paidHours >= hours) return 'paid';
  return paidHours === 0 ? 'sampled' : 'mixed';
}

/** The basis of several figures together: the one they all share, else `mixed`; null with none. */
function basisOfAll(bases: ReadonlyArray<FundingBasis | null>): FundingBasis | null {
  const known = bases.filter((basis): basis is FundingBasis => basis !== null);
  if (known.length === 0) return null;
  return known.every((basis) => basis === known[0]) ? known[0] : 'mixed';
}

/** Share of a window's hours that have a rate, 0 to 1. */
const coverageOf = (window: FundingWindowDigest | undefined, key: FundingWindow): number =>
  window ? Math.min(1, window.hours / FUNDING_WINDOWS[key].hours) : 0;

/** Whether a window has enough hours behind it to show a figure. */
const qualifies = (window: FundingWindowDigest | undefined, key: FundingWindow): window is FundingWindowDigest =>
  window !== undefined && window.hours > 0 && coverageOf(window, key) >= FUNDING_COVERAGE_FLOOR;

function averageCell(window: FundingWindowDigest | undefined, key: FundingWindow): FundingAverageCell {
  const coverage = coverageOf(window, key);
  const basis = window ? basisOf(window.paidHours, window.hours) : null;
  if (!qualifies(window, key) || window.sum === null) return { avg: null, avgYr: null, coverage, hours: window?.hours ?? 0, basis };
  const avg = window.sum / window.hours;
  return { avg, avgYr: annualFundingPct(avg), coverage, hours: window.hours, basis };
}

/** The digest of each market by id. */
const digestById = (digest: FundingDigest): Map<string, FundingMarketDigest> => new Map(digest.markets.map((entry) => [entry.market, entry]));

/**
 * F7. Each tradable market's average rate over 24 h, 7 d and 30 d: the mean of the hourly rates that have a
 * value (the paid one, else the sampled one), null under 80 % of the window's hours. A market the table has
 * no row for has every cell null with coverage 0.
 */
export function fundingAverages(perps: PerpsRows, digest: FundingDigest): FundingAverages {
  const known = digestById(digest);
  const rows: FundingAverageRow[] = [...perps.rows].sort(byOiThenId).map((row) => {
    const own = known.get(row.id);
    return { id: row.id, '24h': averageCell(own?.['24h'], '24h'), '7d': averageCell(own?.['7d'], '7d'), '30d': averageCell(own?.['30d'], '30d') };
  });
  const windowFigure = (key: FundingWindow) => {
    const cells = rows.map((row) => row[key]).filter((cell) => cell.avg !== null);
    return { hours: FUNDING_WINDOWS[key].hours, qualified: cells.length, basis: basisOfAll(cells.map((cell) => cell.basis)) };
  };
  return {
    coverageFloor: FUNDING_COVERAGE_FLOOR,
    windows: { '24h': windowFigure('24h'), '7d': windowFigure('7d'), '30d': windowFigure('30d') },
    rows,
  };
}

/** One window of F6: the markets whose rate was of one sign at the first hour with a value and of the other at the last. */
function flipWindow(perps: PerpsRows, known: ReadonlyMap<string, FundingMarketDigest>, key: FundingWindow): FundingFlips['windows']['24h'] {
  const flips: FundingFlipRow[] = [];
  const bases: Array<FundingBasis | null> = [];
  let qualified = 0;
  for (const row of perps.rows) {
    const window = known.get(row.id)?.[key];
    if (!qualifies(window, key) || window.first === null || window.last === null) continue;
    qualified++;
    bases.push(basisOf(window.paidHours, window.hours));
    // A rate of exactly 0 is on neither side: it never starts or ends a flip.
    if (window.first * window.last >= 0) continue;
    flips.push({
      id: row.id,
      name: row.name,
      dex: row.dex,
      from: window.first,
      to: window.last,
      direction: window.last > 0 ? 'toLongsPay' : 'toShortsPay',
      oiUsd: row.oiUsd,
      coverage: coverageOf(window, key),
      basis: basisOf(window.paidHours, window.hours) as FundingBasis,
    });
  }
  flips.sort(byOiThenId);
  return { hours: FUNDING_WINDOWS[key].hours, qualified, basis: basisOfAll(bases), count: flips.length, rows: flips.slice(0, FUNDING_FLIPS_LIST_SIZE) };
}

/** F6. Sign flips over 24 h and 7 d. */
export function fundingFlips(perps: PerpsRows, digest: FundingDigest): FundingFlips {
  const known = digestById(digest);
  return { coverageFloor: FUNDING_COVERAGE_FLOOR, windows: { '24h': flipWindow(perps, known, '24h'), '7d': flipWindow(perps, known, '7d') } };
}

/* ---- The answer ---- */

/** The history as an input of a block: `unavailable` with no copy or an empty table, `stale` after two of its periods. */
function historyPart(digest: FundingDigest | null, now: number): Part {
  if (!digest) return { status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.FUNDING_HISTORY_NO_COPY] };
  if (digest.markets.length === 0) return { status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.FUNDING_HISTORY_WARMING] };
  const status = ageStatus(digest.readAtMs, now, FUNDING_HISTORY_STALE_AFTER_PERIODS * FUNDING_HISTORY_ACTIVE_S * 1000);
  return { status, readAt: digest.readAtMs, source: ['liquidterminal'], reasons: status === 'stale' ? [PERPS_REASON.FUNDING_HISTORY_STALE] : [] };
}

/** An input the block would like and does not have: it makes the block `partial` and says why. */
const missing = (reason: string): Part => ({ status: 'unavailable', readAt: null, source: [], reasons: [reason] });

/**
 * What the history blocks lack even when the table is read: no paid rate stored at all (every figure is then
 * `sampled`), or a window that no market covers well enough yet (`qualified` is the count of markets that
 * reach the floor, one per window the block reports). Each makes the block `partial` and says why.
 */
function historyGaps(digest: FundingDigest | null, qualified: readonly number[]): Part[] {
  if (!digest || digest.markets.length === 0) return [];
  const gaps: Part[] = [];
  if (digest.markets.every((entry) => entry['30d'].paidHours === 0)) gaps.push(missing(PERPS_REASON.FUNDING_PAID_NOT_STORED));
  if (qualified.some((count) => count === 0)) gaps.push(missing(PERPS_REASON.FUNDING_HISTORY_WARMING));
  return gaps;
}

/**
 * The Funding tab for a snapshot and a pass over the hourly table, either of which may be missing.
 *
 * - `headline`, `lists`, `paid`, `pairs` need the snapshot alone; `cuts` also takes the categories copy as an
 *   optional input (`partial` without it, `byCategory` null);
 * - `flips` and `averages` need both the snapshot (which markets, their open interest) and the table: with an
 *   empty table they are `unavailable` (`FUNDING_HISTORY_WARMING`), and with a table that has no paid rate or a
 *   window no market covers they are `partial` (`FUNDING_PAID_NOT_STORED`, `FUNDING_HISTORY_WARMING`).
 */
export function buildFunding(snapshot: PerpsSnapshot | null, digest: FundingDigest | null, now: number): PerpsFunding {
  const market = marketPart(snapshot);
  const perps = snapshot?.perps ?? null;
  const categories = referencePart(snapshot?.reference.categories ?? null, now, PERPS_CATEGORIES_STALE_AFTER_MS, {
    missing: PERPS_REASON.CATEGORIES_NO_COPY,
    stale: PERPS_REASON.CATEGORIES_STALE,
  });
  // Both history blocks are worked out once, here: the gaps they report come from their own windows.
  const history = perps && digest && digest.markets.length > 0 ? { averages: fundingAverages(perps, digest), flips: fundingFlips(perps, digest) } : null;

  return {
    updatedAt: snapshot?.updatedAt ?? now,
    seq: snapshot?.seq ?? null,
    headline: block([market], () => fundingHeadline(required(perps), now)),
    lists: block([market], () => fundingLists(required(perps))),
    paid: block([market], () => fundingPaid(required(perps))),
    pairs: block([market], () => fundingPairs(required(perps))),
    cuts: block([market], () => fundingCuts(required(perps)), [categories]),
    flips: blockNeedingAll(
      [market, historyPart(digest, now)],
      () => required(history).flips,
      historyGaps(digest, history ? FUNDING_FLIP_WINDOWS.map((key) => history.flips.windows[key].qualified) : [])
    ),
    averages: blockNeedingAll(
      [market, historyPart(digest, now)],
      () => required(history).averages,
      historyGaps(digest, history ? FUNDING_WINDOW_KEYS.map((key) => history.averages.windows[key].qualified) : [])
    ),
  };
}
