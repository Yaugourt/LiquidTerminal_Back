import { HIP4_AWAITING_ROWS, HIP4_CLOSE_WINDOWS_MS, HIP4_PROTOCOL, HIP4_SCHEDULE_DAYS } from '../../constants/hip4';
import { hip4CategorySchema, type Hip4Category } from '../../contracts/hip4/digest';
import {
  hip4ClosesWindowSchema,
  type Hip4CategoryCounts,
  type Hip4ClosesWindow,
  type Hip4MarketSort,
  type Hip4MarketsAwaiting,
  type Hip4MarketsGlance,
  type Hip4MarketsSchedule,
  type Hip4MarketsTab,
  type Hip4MarketsTable,
  type Hip4SortDir,
} from '../../contracts/hip4/markets-tab';
import type { Hip4OverviewMarket } from '../../contracts/hip4/overview';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { blockNeedingAll, required, unavailableBecause } from '../perps/perps.overview';
import { sumKnown, type Hip4Digest } from './hip4.digest';
import { hip4Odds } from './hip4.odds';
import { contextsPart, marketsPart, rowsPart, templatesPart, type Hip4BlockInput } from './hip4.parts';
import { withPrices, type Hip4LastTrades } from './hip4.price';
import { closingCounts, withStatus } from './hip4.rows';

/*
 * The blocks of `GET /hip4/markets`, built from the digest and the times of the copies it was made of. Pure: no I/O, no
 * clock but the one given. States, windows, the sort by closing time and the schedule all use one instant: the reading
 * of the market list.
 */

const DAY_MS = 24 * 60 * 60_000;
const WINDOW_MS: Record<Hip4ClosesWindow, number> = { '1h': HIP4_CLOSE_WINDOWS_MS.h1, '24h': HIP4_CLOSE_WINDOWS_MS.h24, '7d': HIP4_CLOSE_WINDOWS_MS.d7 };

/** The filters of the list; `null` is "not filtered". `deployer` is in the registry's spelling. */
export interface Hip4MarketsFilters {
  category: Hip4Category | null;
  deployer: string | null;
  status: Hip4OverviewMarket['status'] | null;
  closes: Hip4ClosesWindow | null;
  /** Part of a title, accents and case ignored. */
  q: string | null;
}

export interface Hip4MarketsQuery extends Hip4MarketsFilters {
  sort: Hip4MarketSort;
  /** Null: the measure's own direction (the most first, the soonest first, A to Z). */
  dir: Hip4SortDir | null;
  page: number;
  size: number;
}

const DEFAULT_DIR: Record<Hip4MarketSort, Hip4SortDir> = { contracts: 'desc', collateral: 'desc', closes: 'asc', title: 'asc' };

/**
 * A title as it is sorted and searched: accents and case put aside (the search finds "Atlético" for "atletico"), then code
 * by code, so that the order does not depend on the server's locale.
 */
export function titleKey(title: string): string {
  return title.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

const MEASURE: Record<Hip4MarketSort, (row: Hip4OverviewMarket) => number | string | null> = {
  contracts: (row) => row.contracts24h,
  collateral: (row) => row.collateralUsdc,
  closes: (row) => row.closesAt,
  title: (row) => titleKey(row.title),
};

/** Ties to the most contracts, then the kind and the number: the order never depends on the list's, nor on the direction. */
function tieBreak(a: Hip4OverviewMarket, b: Hip4OverviewMarket): number {
  return (b.contracts24h ?? -1) - (a.contracts24h ?? -1) || a.kind.localeCompare(b.kind) || a.id - b.id;
}

/** The rows in the order of a measure; a row without it comes last whatever the direction. */
export function sortMarkets(rows: readonly Hip4OverviewMarket[], sort: Hip4MarketSort, dir: Hip4SortDir): Hip4OverviewMarket[] {
  const sign = dir === 'asc' ? 1 : -1;
  return rows
    .map((row) => ({ row, value: MEASURE[sort](row) }))
    .sort((a, b) => {
      if (a.value === null || b.value === null) return Number(a.value === null) - Number(b.value === null) || tieBreak(a.row, b.row);
      return (a.value < b.value ? -sign : a.value > b.value ? sign : 0) || tieBreak(a.row, b.row);
    })
    .map(({ row }) => row);
}

const closesWithin = (row: Hip4OverviewMarket, window: Hip4ClosesWindow, readAt: number): boolean =>
  row.status === 'live' && row.closesAt !== null && row.closesAt - readAt <= WINDOW_MS[window];

type Facet = 'category' | 'deployer' | 'status' | 'closes';

/** True when the row passes the search and every filter but `skip`: what a facet's counts are made over. */
function matcher(filters: Hip4MarketsFilters, readAt: number): (row: Hip4OverviewMarket, skip?: Facet) => boolean {
  const needle = filters.q === null ? null : titleKey(filters.q);
  return (row, skip) =>
    (needle === null || titleKey(row.title).includes(needle)) &&
    (skip === 'category' || filters.category === null || row.category === filters.category) &&
    (skip === 'deployer' || filters.deployer === null || row.deployer === filters.deployer) &&
    (skip === 'status' || filters.status === null || row.status === filters.status) &&
    (skip === 'closes' || filters.closes === null || closesWithin(row, filters.closes, readAt));
}

/** Every value of a facet with the markets that pass the other filters and have it; a value nobody has says 0. */
function facetOf<Value extends string>(
  rows: readonly Hip4OverviewMarket[],
  values: readonly Value[],
  has: (row: Hip4OverviewMarket, value: Value) => boolean
): { all: number; values: Record<Value, number> } {
  return { all: rows.length, values: Object.fromEntries(values.map((value) => [value, rows.filter((row) => has(row, value)).length])) as Record<Value, number> };
}

/** The deployer names of the facet: the registry in its order, `protocol`, then any other name a market carries. */
function deployerNames(digest: Hip4Digest): string[] {
  const names = [...digest.registry, HIP4_PROTOCOL];
  const others = digest.byDeployer.map((row) => row.deployer).filter((name) => !names.includes(name));
  return [...names, ...others.sort()];
}

/** The sum of a question's prices, which last trades cannot give; null for a market that is one outcome. */
const sumOf = (row: Hip4OverviewMarket): { value: null; reason: string } | null => (row.kind === 'question' ? { value: null, reason: HIP4_REASON.BOOKS_NOT_BUILT } : null);

function tableData(digest: Hip4Digest, listed: readonly Hip4OverviewMarket[], query: Hip4MarketsQuery, readAt: number, trades: Hip4LastTrades): Hip4MarketsTable {
  const matches = matcher(query, readAt);
  const found = listed.filter((row) => matches(row));
  const dir = query.dir ?? DEFAULT_DIR[query.sort];
  const page = Math.min(query.page, Math.max(1, Math.ceil(found.length / query.size)));
  const shown = sortMarkets(found, query.sort, dir).slice((page - 1) * query.size, page * query.size);
  const others = (skip: Facet) => listed.filter((row) => matches(row, skip));
  return {
    total: found.length,
    page,
    size: query.size,
    sort: query.sort,
    dir,
    rows: withPrices(shown, digest.outcomeInfo, trades).map((row) => ({ ...row, sum: sumOf(row) })),
    counts: {
      category: facetOf(others('category'), hip4CategorySchema.options, (row, value) => row.category === value),
      deployer: facetOf(others('deployer'), deployerNames(digest), (row, value) => row.deployer === value),
      status: facetOf(others('status'), ['live', 'awaiting'], (row, value) => row.status === value),
      closes: facetOf(others('closes'), hip4ClosesWindowSchema.options, (row, value) => closesWithin(row, value, readAt)),
    },
    rules: { price: 'last', maxSpreadPts: null, minSize: null },
  };
}

function glanceData(digest: Hip4Digest, listed: readonly Hip4OverviewMarket[], readAt: number, contextsRead: boolean): Hip4MarketsGlance {
  const live = listed.filter((row) => row.status === 'live');
  const awaiting = listed.filter((row) => row.status === 'awaiting');
  const split = (rows: readonly Hip4OverviewMarket[]) => {
    const questions = rows.filter((row) => row.kind === 'question').length;
    return { total: rows.length, questions, isolated: rows.length - questions };
  };
  const collateral = (rows: readonly Hip4OverviewMarket[]) =>
    sumKnown(
      rows.map((row) => row.collateralUsdc),
      contextsRead
    );
  const known = listed.map((row) => row.collateralUsdc).filter((value): value is number => value !== null);
  const total = digest.totals.contracts24h;
  return {
    marketsOpen: split(listed),
    live: split(live),
    awaiting: awaiting.length,
    collateralUsdc: { total: digest.totals.collateralUsdc, live: collateral(live), awaiting: collateral(awaiting), largest: known.length > 0 ? Math.max(...known) : null, method: 'ours' },
    contracts24h: {
      total,
      sports: digest.byCategory.find((row) => row.category === 'sports')?.contracts24h ?? null,
      marketsTraded: total === null ? null : listed.filter((row) => (row.contracts24h ?? 0) > 0).length,
    },
    closes: closingCounts(digest.markets, readAt).closes,
  };
}

function categoryCounts(rows: readonly Hip4OverviewMarket[]): Hip4CategoryCounts {
  const byCategory = Object.fromEntries(hip4CategorySchema.options.map((category) => [category, 0])) as Record<Hip4Category, number>;
  for (const row of rows) byCategory[row.category] += 1;
  return { total: rows.length, byCategory };
}

function scheduleData(listed: readonly Hip4OverviewMarket[], readAt: number, contextsRead: boolean): Hip4MarketsSchedule {
  const first = Math.floor(readAt / DAY_MS) * DAY_MS;
  const days: Hip4OverviewMarket[][] = Array.from({ length: HIP4_SCHEDULE_DAYS }, () => []);
  const later: Hip4OverviewMarket[] = [];
  const noKey: Hip4OverviewMarket[] = [];
  for (const row of listed) {
    if (row.status !== 'live') continue;
    if (row.closesAt === null) noKey.push(row);
    else (days[Math.floor((row.closesAt - first) / DAY_MS)] ?? later).push(row);
  }
  return {
    days: days.map((rows, index) => ({
      at: first + index * DAY_MS,
      ...categoryCounts(rows),
      collateralUsdc: sumKnown(rows.map((row) => row.collateralUsdc), contextsRead),
      collateralUnknown: rows.filter((row) => row.collateralUsdc === null).length,
    })),
    later: categoryCounts(later),
    noKey: categoryCounts(noKey),
  };
}

function awaitingData(digest: Hip4Digest, listed: readonly Hip4OverviewMarket[], readAt: number, trades: Hip4LastTrades): Hip4MarketsAwaiting {
  const awaiting = listed.filter((row) => row.status === 'awaiting');
  const longest = sortMarkets(awaiting, 'closes', 'asc').slice(0, HIP4_AWAITING_ROWS);
  return { total: awaiting.length, rows: withPrices(longest, digest.outcomeInfo, trades).map((row) => ({ ...row, delayMs: readAt - required(row.closesAt) })) };
}

/**
 * The Markets tab for a market list, the digest made from it and the contexts beside it, any of which may be missing.
 *
 * - `glance`, `schedule`, `awaiting` and `table` need the market list: `unavailable` without it. The contexts, the
 *   template registry and the unread rows are optional inputs, as on the Overview: without them the contracts and the
 *   collateral are null, the titles fall back to the markets' names, and the block is `partial` with the reason;
 * - `glance`, `schedule` and `awaiting` are about every listed market; the filters are `table`'s alone;
 * - a row carries the price of its lead outcome, the last trade `trades` holds, or the reason there is none;
 * - `odds` is made of the mids, so it needs the contexts as well;
 * - `quotes` (spread, size, implied probability) needs the books, which a later unit reads.
 */
export function buildHip4MarketsTab(input: Hip4BlockInput, query: Hip4MarketsQuery, trades: Hip4LastTrades): Hip4MarketsTab {
  const { copy, digest, contextsAt, now } = input;
  const listed = copy && digest ? digest.markets.map((row) => withStatus(row, copy.readAt)) : null;
  const markets = marketsPart(copy, now);
  const contexts = contextsPart(contextsAt, digest, now);
  const rows = rowsPart(copy);
  const optional = [contexts, ...rows, ...templatesPart(copy, now)];
  const { category, deployer, status, closes, q } = query;
  return {
    asOf: { marketsAt: copy?.readAt ?? null, contextsAt, templatesAt: copy?.templates?.readAt ?? null },
    filters: { category, deployer, status, closes, q },
    glance: blockNeedingAll([markets], () => glanceData(required(digest), required(listed), required(copy).readAt, contextsAt !== null), optional),
    schedule: blockNeedingAll([markets], () => scheduleData(required(listed), required(copy).readAt, contextsAt !== null), rows),
    awaiting: blockNeedingAll([markets], () => awaitingData(required(digest), required(listed), required(copy).readAt, trades), optional),
    odds: blockNeedingAll([markets, contexts], () => hip4Odds(required(copy), required(digest)), rows),
    quotes: unavailableBecause(HIP4_REASON.BOOKS_NOT_BUILT),
    table: blockNeedingAll([markets], () => tableData(required(digest), required(listed), query, required(copy).readAt, trades), optional),
  };
}
