import { HIP4_DAY_MS, HIP4_PROTOCOL, HIP4_SETTLED_AWAITING_ROWS, HIP4_SETTLED_PROVIDER_LATE_MS, HIP4_SETTLED_STALE_AFTER_MS } from '../../constants/hip4';
import { hip4CategorySchema, type Hip4Category } from '../../contracts/hip4/digest';
import {
  hip4ResultDetailSchema,
  hip4ResultKindSchema,
  type Hip4ResultDetail,
  type Hip4ResultKind,
  type Hip4Settled,
  type Hip4SettledBreakdown,
  type Hip4SettledDays,
  type Hip4SettledGlance,
  type Hip4SettledRow,
  type Hip4SettledSort,
  type Hip4SettledTable,
} from '../../contracts/hip4/settled';
import type { Hip4DayCounts, Hip4SettledHead } from '../../contracts/hip4/settled-store';
import { HIP4_REASON } from '../../contracts/hip4/status';
import { blockNeedingAll, missingPart, required, type Part } from '../perps/perps.overview';
import type { Hip4Digest } from './hip4.digest';
import { titleKey } from './hip4.markets-tab';
import { contextsPart, gate, marketsPart, rowsPart, templatesPart, type Hip4BlockInput } from './hip4.parts';
import { withStatus } from './hip4.rows';
import { utcDayOf } from './hip4.settled-book';

/*
 * The blocks of `GET /hip4/settled`, built from the results held and the market list. Pure: no I/O, no clock but the one
 * given.
 */

/** What the store holds, as one reading of it. */
export interface Hip4SettledView {
  head: Hip4SettledHead;
  rows: readonly Hip4SettledRow[];
  /** `[yes, no, fraction]` by UTC day: they outlive the rows. */
  days: ReadonlyMap<string, Hip4DayCounts>;
}

export interface Hip4SettledInput extends Hip4BlockInput {
  /** The tracker's switch. */
  enabled: boolean;
  /** Null when the store holds nothing or cannot be read. */
  view: Hip4SettledView | null;
}

/** The filters of the table; `null` is "not filtered". `deployer` is in the spelling of the registry or of the results. */
export interface Hip4SettledFilters {
  category: Hip4Category | null;
  deployer: string | null;
  result: Hip4ResultKind | null;
  detail: Hip4ResultDetail | null;
  /** Part of a title or of an outcome's name, accents and case ignored. */
  q: string | null;
}

export interface Hip4SettledQuery extends Hip4SettledFilters {
  sort: Hip4SettledSort;
  /** Null: the most recent, or the longest, first. */
  dir: 'asc' | 'desc' | null;
  page: number;
  size: number;
}

/** The deployers results can be asked for: the registry in its order, `protocol`, then any other name a result carries. */
export function hip4SettledDeployers(registry: readonly string[], rows: readonly Hip4SettledRow[]): string[] {
  const names = [...registry, HIP4_PROTOCOL];
  const known = new Set(names);
  const others = new Set<string>();
  for (const { deployer } of rows) if (deployer !== null && !known.has(deployer)) others.add(deployer);
  return [...names, ...[...others].sort()];
}

const MEASURE: Record<Hip4SettledSort, (row: Hip4SettledRow) => number | null> = {
  settled: (row) => row.settledAt,
  closes: (row) => row.closesAt,
  delay: (row) => row.delayMs,
};

/** The rows in the order of a measure; a row without it comes last whatever the direction. Ties: the latest settled, then the outcome number. */
export function sortResults(rows: readonly Hip4SettledRow[], sort: Hip4SettledSort, dir: 'asc' | 'desc'): Hip4SettledRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  const measure = MEASURE[sort];
  const tie = (a: Hip4SettledRow, b: Hip4SettledRow): number => b.settledAt - a.settledAt || b.outcomeId - a.outcomeId;
  return [...rows].sort((a, b) => {
    const [x, y] = [measure(a), measure(b)];
    if (x === null || y === null) return Number(x === null) - Number(y === null) || tie(a, b);
    return (x - y) * sign || tie(a, b);
  });
}

/** What the search reads of a row, worked out once per row: a row is never changed, only replaced. */
const searchKeys = new WeakMap<Hip4SettledRow, string>();
function searchKey(row: Hip4SettledRow): string {
  let key = searchKeys.get(row);
  if (key === undefined) {
    key = titleKey(`${row.title ?? ''}\n${row.outcomeName ?? ''}`);
    searchKeys.set(row, key);
  }
  return key;
}

type Facet = 'category' | 'deployer' | 'result' | 'detail';

/** True when the row passes the search and every filter but `skip`: what a facet's counts are made over. */
function matcher(filters: Hip4SettledFilters): (row: Hip4SettledRow, skip?: Facet) => boolean {
  const needle = filters.q === null ? null : titleKey(filters.q);
  return (row, skip) =>
    (needle === null || searchKey(row).includes(needle)) &&
    (skip === 'category' || filters.category === null || row.category === filters.category) &&
    (skip === 'deployer' || filters.deployer === null || row.deployer === filters.deployer) &&
    (skip === 'result' || filters.result === null || row.result.kind === filters.result) &&
    (skip === 'detail' || filters.detail === null || row.detail === filters.detail);
}

/** Every value of a facet with the results that pass the other filters and have it; a value nobody has says 0. */
function facetOf<Value extends string>(rows: readonly Hip4SettledRow[], values: readonly Value[], of: (row: Hip4SettledRow) => Value | null): { all: number; values: Record<Value, number> } {
  const counts = Object.fromEntries(values.map((value) => [value, 0])) as Record<Value, number>;
  for (const row of rows) {
    const value = of(row);
    if (value !== null && Object.prototype.hasOwnProperty.call(counts, value)) counts[value] += 1;
  }
  return { all: rows.length, values: counts };
}

function tableData(rows: readonly Hip4SettledRow[], deployers: readonly string[], query: Hip4SettledQuery): Hip4SettledTable {
  const matches = matcher(query);
  const found = rows.filter((row) => matches(row));
  const dir = query.dir ?? 'desc';
  const page = Math.min(query.page, Math.max(1, Math.ceil(found.length / query.size)));
  const others = (skip: Facet) => rows.filter((row) => matches(row, skip));
  return {
    total: found.length,
    page,
    size: query.size,
    sort: query.sort,
    dir,
    rows: sortResults(found, query.sort, dir).slice((page - 1) * query.size, page * query.size),
    counts: {
      category: facetOf(others('category'), hip4CategorySchema.options, (row) => row.category),
      deployer: facetOf(others('deployer'), deployers, (row) => row.deployer),
      result: facetOf(others('result'), hip4ResultKindSchema.options, (row) => row.result.kind),
      detail: facetOf(others('detail'), hip4ResultDetailSchema.options, (row) => row.detail),
    },
  };
}

/** The middle of the values, the mean of the two middle ones for an even number (to the millisecond); null when there is none. */
export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[half] : Math.round((sorted[half - 1] + sorted[half]) / 2);
}

/** Counts by result and the delay, over the results that have one. */
function tally(rows: readonly Hip4SettledRow[]): { results: number; yes: number; no: number; fraction: number; delay: { medianMs: number | null; maxMs: number | null; of: number } } {
  const counts = { yes: 0, no: 0, fraction: 0 };
  const delays: number[] = [];
  for (const row of rows) {
    counts[row.result.kind] += 1;
    if (row.delayMs !== null) delays.push(row.delayMs);
  }
  return { results: rows.length, ...counts, delay: { medianMs: medianOf(delays), maxMs: delays.reduce<number | null>((max, value) => (max === null || value > max ? value : max), null), of: delays.length } };
}

/** Every UTC day from the first counted to the reading, the days without a result as true zeros unless a gap covers them. */
export function daysData(view: Hip4SettledView): Hip4SettledDays {
  if (view.days.size === 0) return { points: [] };
  const names = [...view.days.keys()].sort();
  const reading = utcDayOf(view.head.listedAt ?? view.head.savedAt);
  const last = Date.parse(names[names.length - 1] > reading ? names[names.length - 1] : reading);
  const points: Hip4SettledDays['points'] = [];
  for (let at = Date.parse(names[0]); at <= last; at += HIP4_DAY_MS) {
    const [yes, no, fraction] = view.days.get(utcDayOf(at)) ?? [0, 0, 0];
    points.push({ at, yes, no, fraction, partial: view.head.gaps.some((gap) => gap.from < at + HIP4_DAY_MS && (gap.to ?? Infinity) > at) });
  }
  return { points };
}

export function glanceData(view: Hip4SettledView): Hip4SettledGlance {
  const { results, yes, no, fraction, delay } = tally(view.rows);
  const provider = view.rows.filter((row) => row.settledAtSource === 'provider').length;
  const lastWeek = daysData(view).points.slice(-7);
  const { followedSince, gaps, pending, unread } = view.head;
  return {
    results,
    last7d: lastWeek.reduce((sum, day) => sum + day.yes + day.no + day.fraction, 0),
    byKind: { yes, no, fraction },
    bySource: { provider, detected: results - provider },
    delay,
    coverage: { since: view.rows.reduce<number | null>((first, row) => (first === null || row.settledAt < first ? row.settledAt : first), null), followedSince, gaps, pending, unread },
  };
}

/** The rows by a value of theirs, one group per value of `always` even without a row, the most results first, `null` last. */
function groupsOf<Value extends string>(rows: readonly Hip4SettledRow[], always: readonly Value[], of: (row: Hip4SettledRow) => Value | null) {
  const groups = new Map<Value | null, Hip4SettledRow[]>(always.map((value) => [value, []]));
  for (const row of rows) {
    const value = of(row);
    const held = groups.get(value);
    if (held) held.push(row);
    else groups.set(value, [row]);
  }
  return [...groups]
    .map(([value, held]) => ({ value, ...tally(held) }))
    .sort((a, b) => Number(a.value === null) - Number(b.value === null) || b.results - a.results || String(a.value).localeCompare(String(b.value)));
}

export function breakdownData(rows: readonly Hip4SettledRow[], registry: readonly string[]): Hip4SettledBreakdown {
  return {
    byDetail: groupsOf(rows, hip4ResultDetailSchema.options, (row) => row.detail).map(({ value, ...group }) => ({ detail: value as Hip4ResultDetail, ...group })),
    byCategory: groupsOf(rows, ['sports', 'price', 'economy', 'recurring'], (row) => row.category).map(({ value, ...group }) => ({ category: value, ...group })),
    byDeployer: groupsOf(rows, [...registry, HIP4_PROTOCOL], (row) => row.deployer).map(({ value, ...group }) => ({ deployer: value, inRegistry: value !== null && registry.includes(value), ...group })),
  };
}

function awaitingData(digest: Hip4Digest, readAt: number): NonNullable<Hip4Settled['awaiting']['data']> {
  const awaiting = digest.markets
    .map((row) => withStatus(row, readAt))
    .filter((row) => row.status === 'awaiting')
    .map((row) => ({ ...row, waitMs: readAt - required(row.closesAt) }))
    .sort((a, b) => b.waitMs - a.waitMs || (b.contracts24h ?? -1) - (a.contracts24h ?? -1) || a.kind.localeCompare(b.kind) || a.id - b.id);
  return { total: awaiting.length, marketsOpen: digest.markets.length, rows: awaiting.slice(0, HIP4_SETTLED_AWAITING_ROWS) };
}

/** The store as inputs: the results themselves (needed), then what makes them a part only of what there is. Shared by the Settled tab and a market's page. */
export function storeParts(view: Hip4SettledView | null, enabled: boolean, now: number): { needed: Part; optional: Part[] } {
  if (!enabled) return { needed: missingPart(HIP4_REASON.SETTLEMENTS_OFF), optional: [] };
  if (!view) return { needed: missingPart(HIP4_REASON.SETTLEMENTS_NO_COPY), optional: [] };
  const { head } = view;
  const source: Part['source'] = ['hyperliquid', 'hypedexer'];
  const readAt = head.listedAt ?? head.savedAt;
  const stale = head.listedAt === null || now - head.listedAt > HIP4_SETTLED_STALE_AFTER_MS;
  const optional: Part[] = [];
  if (!head.seeded) optional.push(gate('partial', readAt, [HIP4_REASON.SETTLEMENTS_SEEDING], source));
  else if (head.providerAt === null || now - head.providerAt > HIP4_SETTLED_PROVIDER_LATE_MS) optional.push(gate('partial', readAt, [HIP4_REASON.SETTLEMENTS_PROVIDER_LATE], source));
  return { needed: gate(stale ? 'stale' : 'ok', readAt, stale ? [HIP4_REASON.SETTLEMENTS_STALE] : [], source), optional };
}

/**
 * The Settled tab.
 *
 * - `glance`, `days`, `breakdown` and `table` are made of the results held: `unavailable` without the store or with the
 *   tracker off, `stale` when the tracker last followed the list more than three minutes ago, `partial` while the
 *   provider's history is being read, when its list has not been read for three hours, or without the market list (the
 *   registry of deployers comes from it);
 * - `awaiting` is made of the market list alone, as the Markets tab's;
 * - the filters are `table`'s alone.
 */
export function buildHip4Settled(input: Hip4SettledInput, query: Hip4SettledQuery): Hip4Settled {
  const { copy, digest, contextsAt, view, enabled, now } = input;
  const store = storeParts(view, enabled, now);
  const optional = [...store.optional, ...(copy ? rowsPart(copy) : [missingPart(HIP4_REASON.MARKETS_NO_COPY)])];
  const registry = digest?.registry ?? [];
  const { category, deployer, result, detail, q } = query;
  return {
    asOf: { marketsAt: copy?.readAt ?? null, contextsAt, templatesAt: copy?.templates?.readAt ?? null },
    filters: { category, deployer, result, detail, q },
    glance: blockNeedingAll([store.needed], () => glanceData(required(view)), store.optional),
    days: blockNeedingAll([store.needed], () => daysData(required(view)), store.optional),
    awaiting: blockNeedingAll([marketsPart(copy, now)], () => awaitingData(required(digest), required(copy).readAt), [contextsPart(contextsAt, digest, now), ...rowsPart(copy), ...templatesPart(copy, now)]),
    breakdown: blockNeedingAll([store.needed], () => breakdownData(required(view).rows, registry), optional),
    table: blockNeedingAll([store.needed], () => tableData(required(view).rows, hip4SettledDeployers(registry, required(view).rows), query), optional),
  };
}
