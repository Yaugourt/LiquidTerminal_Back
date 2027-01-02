import { PROJECTS_OVERVIEW_BATCHES, PROJECTS_OVERVIEW_BY_VALUE, PROJECTS_OVERVIEW_LARGEST_BATCHES, PROJECTS_RECENT_WINDOW_MS, PROJECTS_TVL_FLOOR_USD } from '../../constants/projects';
import type { Block } from '../../contracts/perps/overview';
import type { ProjectsHistory } from '../../contracts/projects/history';
import {
  PROJECTS_REASON,
  type ProjectsBatches,
  type ProjectsByCategory,
  type ProjectsByValue,
  type ProjectsCategoryRow,
  type ProjectsGlance,
  type ProjectsIndexRow,
  type ProjectsMoves,
  type ProjectsOverview,
} from '../../contracts/projects/overview';
import type { HlSnapshotEntry, ProjectIndexMetric } from '../../types/defillama-context.types';
import { categoryLabel } from './projects.categories';
import { historyData, historyStale, weekChanges, type StoredDays } from './projects.history';
import { movesData, movesStale, type MovesCopy } from './projects.moves';

/*
 * The blocks of `GET /projects/overview`, built from a read of the directory table and a copy of the third-party index.
 * Pure: no I/O, no clock but the one given. A figure no input gives is null, a block no input gives is `unavailable`.
 */

/** One row of the directory, the columns the Overview needs. */
export interface DirectoryRow {
  id: number;
  title: string;
  logo: string | null;
  website: string | null;
  createdAt: number;
  updatedAt: number;
  defillamaSlug: string | null;
  categoryIds: number[];
  /** Read for the Directory and project pages only; the Overview does not need them. */
  token?: string | null;
  twitter?: string | null;
  discord?: string | null;
  telegram?: string | null;
  /** Used for search only, cleaned first; never sent. */
  desc?: string | null;
}

/** A row of the table left out of the directory: another one, `into`, stands for the same project. */
export interface MergedRow {
  id: number;
  title: string;
  token: string | null;
  into: number;
}

/** The directory as read: one row per project, its categories, and when it was read. */
export interface DirectoryRead {
  readAt: number;
  rows: DirectoryRow[];
  /** The rows left out (`oneRowPerProject`): their addresses still lead to the project. */
  merged?: MergedRow[];
  categories: Array<{ id: number; name: string }>;
}

/** Our copy of the third-party index: per linked project, and the Hyperliquid snapshot grouped by parent. */
export interface IndexRead {
  /** When the index itself was read, not when its copy was: the older of its two reads (TVL, fees). */
  readAt: number;
  /** The copy served is older than its TTL: a refresh failed. */
  stale: boolean;
  metrics: ProjectIndexMetric[];
  snapshot: HlSnapshotEntry[];
}

export interface ProjectsOverviewInput {
  directory: DirectoryRead | null;
  index: IndexRead | null;
  /** The daily reading of the TVL histories, or null when there is none. */
  moves: MovesCopy | null;
  /** The stored days of the same series, null while there is none, `not_read` when the read failed. */
  history: StoredDays;
  /** The readings that are switched off: what they would bring is then not waited for. */
  off?: { moves: boolean; days: boolean };
  /** Approved public goods, or null when the count could not be read. */
  publicGoodsApproved: number | null;
  now: number;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function okBlock<T>(readAt: number, source: Block<T>['source'], data: T, reasons: string[] = [], stale = false): Block<T> {
  return { status: stale ? 'stale' : reasons.length > 0 ? 'partial' : 'ok', readAt, source, reasons, data };
}

function unavailable<T>(reason: string): Block<T> {
  return { status: 'unavailable', readAt: null, source: [], reasons: [reason], data: null };
}

/** Categories merged by label: the label, the ids of its variants, and the rows that carry at least one of them. */
export function categoryGroups(directory: DirectoryRead): ProjectsCategoryRow[] {
  const labelOfId = new Map(directory.categories.map((category) => [category.id, categoryLabel(category.name)]));
  const groups = new Map<string, { ids: Set<number>; rows: Set<number> }>();
  for (const category of directory.categories) {
    const label = labelOfId.get(category.id) as string;
    const group = groups.get(label) ?? { ids: new Set<number>(), rows: new Set<number>() };
    group.ids.add(category.id);
    groups.set(label, group);
  }
  for (const row of directory.rows) {
    for (const id of row.categoryIds) {
      const label = labelOfId.get(id);
      if (label) groups.get(label)?.rows.add(row.id);
    }
  }
  return [...groups.entries()]
    .map(([label, group]) => ({ label, ids: [...group.ids].sort((a, b) => a - b), projects: group.rows.size }))
    .filter((group) => group.projects > 0)
    .sort((a, b) => b.projects - a.projects || a.label.localeCompare(b.label));
}

/** Creation days and the rows created on each, the newest first. */
export function creationDays(rows: readonly DirectoryRow[]): Array<{ day: string; added: number }> {
  const days = new Map<string, number>();
  for (const row of rows) {
    const day = dayOf(row.createdAt);
    days.set(day, (days.get(day) ?? 0) + 1);
  }
  return [...days.entries()].map(([day, added]) => ({ day, added })).sort((a, b) => b.day.localeCompare(a.day));
}

function glanceData(directory: DirectoryRead, publicGoodsApproved: number | null, now: number): ProjectsGlance {
  const rows = directory.rows;
  const days = creationDays(rows);
  const lastWrite = rows.reduce<number | null>((newest, row) => Math.max(newest ?? 0, row.createdAt, row.updatedAt), null);
  return {
    listed: rows.length,
    addedLast30d: rows.filter((row) => now - row.createdAt <= PROJECTS_RECENT_WINDOW_MS && row.createdAt <= now).length,
    lastBatch: days[0] ?? null,
    categories: categoryGroups(directory).length,
    linkedToIndex: rows.filter((row) => row.defillamaSlug !== null && row.defillamaSlug !== '').length,
    sitesListed: rows.filter((row) => row.website !== null && row.website.trim() !== '').length,
    sitesChecked: null,
    lastWriteAt: lastWrite,
    publicGoodsApproved,
  };
}

function byCategoryData(directory: DirectoryRead): ProjectsByCategory {
  return { rows: categoryGroups(directory), uncategorized: directory.rows.filter((row) => row.categoryIds.length === 0).length };
}

function batchesData(directory: DirectoryRead): ProjectsBatches {
  const days = creationDays(directory.rows);
  // The sort keeps the newest first among days of the same size.
  const largest = [...days].sort((a, b) => b.added - a.added).slice(0, PROJECTS_OVERVIEW_LARGEST_BATCHES);
  return { rows: days.slice(0, PROJECTS_OVERVIEW_BATCHES), largest, days: days.length };
}

/** A project earns fees when the index gives it more than zero over 24 hours, whatever its TVL: the one rule of the Overview and of the Directory. */
export const earnsFees = (fees24h: number | null): fees24h is number => fees24h !== null && fees24h > 0;

/** The index entry a slug belongs to: the group itself, or the parent group that folds it in. */
export const entryOf = (snapshot: readonly HlSnapshotEntry[], slug: string) => snapshot.find((entry) => entry.slug === slug || entry.memberSlugs.includes(slug)) ?? null;

/**
 * The linked projects with their figures in the index. The link is the slug a moderator typed on the row, never a
 * name. A slug that points to a parent group gets the group's figures, and `products` says how many products they add up.
 */
export function byValueData(directory: DirectoryRead, index: IndexRead, history: StoredDays, now: number): ProjectsByValue {
  const changes = weekChanges(history, now);
  const labelOfId = new Map(directory.categories.map((category) => [category.id, categoryLabel(category.name)]));
  const linked = directory.rows.filter((row) => row.defillamaSlug !== null && row.defillamaSlug !== '');
  const metricOf = new Map(index.metrics.map((metric) => [metric.projectId, metric]));
  const all: ProjectsIndexRow[] = [];
  let withTvl = 0;
  let underFloor = 0;
  let withFees = 0;
  for (const row of linked) {
    const metric = metricOf.get(row.id) ?? null;
    const entry = entryOf(index.snapshot, row.defillamaSlug as string);
    const fees = metric?.fees24h ?? null;
    if (earnsFees(fees)) withFees += 1;
    const hlTvl = metric?.hlTvl ?? entry?.hlTvl ?? null;
    if (hlTvl === null) continue;
    if (hlTvl < PROJECTS_TVL_FLOOR_USD) {
      underFloor += 1;
      continue;
    }
    withTvl += 1;
    all.push({
      projectId: row.id,
      title: row.title,
      logo: row.logo,
      categories: [...new Set(row.categoryIds.map((id) => labelOfId.get(id)).filter((label): label is string => label !== undefined))],
      hlTvl,
      products: entry ? Math.max(1, entry.memberSlugs.length) : null,
      ...changes.of(entry?.slug ?? null),
      fees24h: fees,
    });
  }
  all.sort((a, b) => b.hlTvl - a.hlTvl || a.title.localeCompare(b.title));
  return { origin: 'third-party-index', rows: all.slice(0, PROJECTS_OVERVIEW_BY_VALUE), linked: linked.length, withTvl, underFloor, withFees, change7dTo: changes.to, floorUsd: PROJECTS_TVL_FLOOR_USD };
}

const noMoves = (off: boolean) => unavailable<never>(off ? PROJECTS_REASON.MOVES_OFF : PROJECTS_REASON.MOVES_NO_COPY);

function movesBlock(directory: DirectoryRead, copy: MovesCopy | null, off: boolean, now: number): Block<ProjectsMoves> {
  if (!copy) return noMoves(off);
  const data = movesData(directory.rows, copy);
  const stale = movesStale(copy, now);
  // HYPE's price is Hyperliquid's; the TVL is the index's, as the data says.
  return okBlock(copy.readAt, ['hyperliquid'], data, [...(stale ? [PROJECTS_REASON.MOVES_STALE] : []), ...(data.notRead > 0 ? [PROJECTS_REASON.MOVES_PARTIAL] : [])], stale);
}

/** The stored days, each series under the row the daily reading draws it (`MovesCopy.projects`). */
function historyBlock(directory: DirectoryRead, moves: MovesCopy | null, copy: StoredDays, off: { moves: boolean; days: boolean }, now: number): Block<ProjectsHistory> {
  if (copy === 'not_read') return unavailable(PROJECTS_REASON.HISTORY_NOT_READ);
  if (!moves) return noMoves(off.moves);
  if (!copy) return unavailable(off.days ? PROJECTS_REASON.HISTORY_OFF : PROJECTS_REASON.HISTORY_NO_DAYS);
  const stale = historyStale(copy, now);
  const priced = copy.hype.some((price) => price !== null);
  return okBlock(copy.readAt, priced ? ['hyperliquid'] : [], historyData(directory.rows, moves.projects, copy), [...(stale ? [PROJECTS_REASON.HISTORY_STALE] : []), ...(priced ? [] : [PROJECTS_REASON.HISTORY_NO_HYPE])], stale);
}

/**
 * The Projects Overview. Every block needs the directory; `byValue` also needs the index copy. The approved public
 * goods are optional to the ribbon: without their count it is `partial` with the reason.
 */
export function buildProjectsOverview(input: ProjectsOverviewInput): ProjectsOverview {
  const { directory, index, moves, history, publicGoodsApproved, off = { moves: false, days: false }, now } = input;
  const asOf = { directoryAt: directory?.readAt ?? null, indexAt: index?.readAt ?? null };
  if (!directory) {
    const reason = PROJECTS_REASON.DIRECTORY_UNAVAILABLE;
    return { asOf, glance: unavailable(reason), byCategory: unavailable(reason), batches: unavailable(reason), byValue: unavailable(reason), moves: unavailable(reason), history: unavailable(reason) };
  }
  const at = directory.readAt;
  const glanceReasons = publicGoodsApproved === null ? [PROJECTS_REASON.PUBLIC_GOODS_UNAVAILABLE] : [];
  return {
    asOf,
    glance: okBlock(at, ['liquidterminal'], glanceData(directory, publicGoodsApproved, now), glanceReasons),
    byCategory: okBlock(at, ['liquidterminal'], byCategoryData(directory)),
    batches: okBlock(at, ['liquidterminal'], batchesData(directory)),
    // The figures are the index's, not ours: no source of ours is named, the data says its origin.
    byValue: index ? okBlock(index.readAt, [], byValueData(directory, index, history, now), index.stale ? [PROJECTS_REASON.INDEX_STALE] : [], index.stale) : unavailable(PROJECTS_REASON.INDEX_UNAVAILABLE),
    moves: movesBlock(directory, moves, off.moves, now),
    history: historyBlock(directory, moves, history, off, now),
  };
}

/** True when a block has data: otherwise the route answers 503 and the client asks again. */
export function hasProjectsData(overview: ProjectsOverview): boolean {
  return [overview.glance, overview.byCategory, overview.batches, overview.byValue, overview.moves, overview.history].some((entry) => entry.status !== 'unavailable');
}
