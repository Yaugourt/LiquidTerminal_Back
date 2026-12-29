/**
 * The real histories the tests of "Did deposits move, or only HYPE's price?" run on (see the note of the JSON). `movesCopy`
 * is what the daily loop keeps once it has read them all; `ends` finds the two values of a series in a plain loop written
 * here, so the ends the code takes are checked against a count that is not its own.
 */
import type { MovesCopy } from '../../../src/services/projects/projects.moves';
import type { DirectoryRow } from '../../../src/services/projects/projects.overview';
import type { HlSnapshotEntry, SeriesPoint } from '../../../src/types/defillama-context.types';
import fixture from './tvl-histories-2026-12-29.json';

export const READ_AT = fixture.readAt;
/** The window a reading of 29 December takes: both ends at 00:00 UTC. */
export const WINDOW = { from: '2026-11-28', to: '2026-12-28' };
export const HYPE_CLOSES = fixture.hypeCloses as [string, number][];

export const ROWS: DirectoryRow[] = fixture.rows.map((row) => ({ id: row.id, title: row.title, logo: row.logo, website: null, createdAt: 0, updatedAt: 0, defillamaSlug: row.slug, categoryIds: [] }));
export const INDEX: HlSnapshotEntry[] = fixture.index.map((entry) => ({ ...entry, name: entry.slug, category: null, hlBorrowed: null, globalTvl: entry.hlTvl, change7d: null, monoChain: true, logo: null }));
export const SERIES: Record<string, SeriesPoint[]> = Object.fromEntries(Object.entries(fixture.series as Record<string, number[][]>).map(([slug, points]) => [slug, points.map(([t, v]) => ({ t, v }))]));

/** The first value of a day, or null. */
export function valueOn(slug: string, day: string): number | null {
  for (const point of SERIES[slug]) if (new Date(point.t).toISOString().startsWith(day)) return point.v;
  return null;
}

/** The copy of a complete reading. `projects`: the row each series is drawn under. */
export function movesCopy(projects: Record<string, number>): MovesCopy {
  const read: MovesCopy['read'] = {};
  for (const slug of Object.keys(projects)) {
    const [from, to] = [valueOn(slug, WINDOW.from), valueOn(slug, WINDOW.to)];
    read[slug] = from === null || to === null ? null : { from, to };
  }
  return { readAt: READ_AT, ...WINDOW, hype: { from: 63.535, to: 69.223 }, projects, read, failed: [] };
}
