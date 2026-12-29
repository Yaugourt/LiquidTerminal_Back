import { PROJECTS_MOVES_DAYS, PROJECTS_MOVES_FLOOR_USD, PROJECTS_MOVES_STALE_MS } from '../../constants/projects';
import type { ProjectsMoveRow, ProjectsMoves } from '../../contracts/projects/overview';
import type { SeriesPoint } from '../../types/defillama-context.types';
import type { DirectoryRow } from './projects.overview';

/*
 * "Did deposits move, or only HYPE's price?": the change over 30 days of each project's TVL on Hyperliquid beside the
 * change of HYPE itself. Pure: the reading is in `projects.moves.service.ts`.
 */

const DAY_MS = 86_400_000;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The value at both ends of the window. */
export interface Ends {
  from: number;
  to: number;
}

/** One reading of the window, kept in Redis. */
export interface MovesCopy {
  readAt: number;
  /** Both ends are 00:00 UTC of these days. */
  from: string;
  to: string;
  hype: Ends;
  /** The series to read, by slug in the index, and the row of the directory each is drawn under. */
  projects: Record<string, number>;
  /** A series read: its ends, or null when it has no point on one of the two days. */
  read: Record<string, Ends | null>;
  /** Series whose read failed: asked again at the next look. */
  failed: string[];
}

/**
 * The window a day reads: it ends at 00:00 UTC of the day before, a daily point the index does not change any more (its last
 * point is the running one), and starts 30 days earlier.
 */
export function movesWindow(now: number): { from: string; to: string } {
  const to = Math.floor(now / DAY_MS) * DAY_MS - DAY_MS;
  return { from: isoDay(to - PROJECTS_MOVES_DAYS * DAY_MS), to: isoDay(to) };
}

/** The value at 00:00 UTC of a day: the close of the day before. Null when one of the two closes is missing. */
export function hypeEnds(closes: readonly (readonly [string, number])[], window: { from: string; to: string }): Ends | null {
  const closeOf = new Map(closes);
  const at = (day: string): number | undefined => closeOf.get(isoDay(Date.parse(day) - DAY_MS));
  const [from, to] = [at(window.from), at(window.to)];
  return from && to ? { from, to } : null;
}

/** The point of each end's day, the first of the day; null when a day has none: no neighbour is taken in its place. */
export function seriesEnds(points: readonly SeriesPoint[] | null, window: { from: string; to: string }): Ends | null {
  const at = (day: string): number | undefined => points?.find((point) => isoDay(point.t) === day)?.v;
  const [from, to] = [at(window.from), at(window.to)];
  return from !== undefined && to !== undefined ? { from, to } : null;
}

export const movesStale = (copy: MovesCopy, now: number): boolean => now - Date.parse(copy.to) > PROJECTS_MOVES_STALE_MS;

/**
 * The block. The floor is on the start of the window, the base of the percentage: a project that lost everything stays in
 * the list, one that started from almost nothing is counted apart.
 */
export function movesData(directory: readonly DirectoryRow[], copy: MovesCopy): ProjectsMoves {
  const rowOf = new Map(directory.map((row) => [row.id, row]));
  const listed = (slug: string): DirectoryRow | undefined => rowOf.get(copy.projects[slug]);
  const rows: ProjectsMoveRow[] = [];
  let withoutPoint = 0;
  let underFloor = 0;
  for (const [slug, ends] of Object.entries(copy.read)) {
    const row = listed(slug);
    // A row taken off the directory since the reading leaves the panel with it.
    if (!row) continue;
    if (!ends) withoutPoint += 1;
    else if (ends.from < PROJECTS_MOVES_FLOOR_USD) underFloor += 1;
    else rows.push({ projectId: row.id, title: row.title, logo: row.logo, fromUsd: ends.from, toUsd: ends.to, change: ends.to / ends.from - 1 });
  }
  rows.sort((a, b) => b.change - a.change || a.title.localeCompare(b.title));
  return {
    origin: 'third-party-index',
    from: Date.parse(copy.from),
    to: Date.parse(copy.to),
    days: PROJECTS_MOVES_DAYS,
    hype: { fromUsd: copy.hype.from, toUsd: copy.hype.to, change: copy.hype.to / copy.hype.from - 1 },
    rows,
    floorUsd: PROJECTS_MOVES_FLOOR_USD,
    underFloor,
    withoutPoint,
    notRead: copy.failed.filter(listed).length,
  };
}
