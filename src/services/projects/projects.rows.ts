import { sameProject } from '../project/project-identity';
import type { DirectoryRow, MergedRow } from './projects.overview';

/*
 * One row per project. The table can hold a project twice under two spellings: three did, added in July 2026 by an import
 * that compared titles only. The rows stay in the table (a moderator removes them); what we list and count is the project.
 */

const filled = (value: string | null | undefined): boolean => (value?.trim() ?? '') !== '';

/** The first value typed, the kept row first. */
const first = <K extends 'logo' | 'website' | 'token' | 'twitter' | 'discord' | 'telegram' | 'desc'>(rows: readonly DirectoryRow[], key: K): DirectoryRow[K] =>
  (rows.find((row) => filled(row[key])) ?? rows[0])[key];

/** Rows of one project as one: the kept row, its empty fields filled from the others, listed since the earliest of them. */
function merge(rows: readonly DirectoryRow[]): DirectoryRow {
  const [kept] = rows;
  return {
    ...kept,
    logo: first(rows, 'logo'),
    website: first(rows, 'website'),
    token: first(rows, 'token'),
    twitter: first(rows, 'twitter'),
    discord: first(rows, 'discord'),
    telegram: first(rows, 'telegram'),
    desc: first(rows, 'desc'),
    categoryIds: (rows.find((row) => row.categoryIds.length > 0) ?? kept).categoryIds,
    createdAt: Math.min(...rows.map((row) => row.createdAt)),
    updatedAt: Math.max(...rows.flatMap((row) => [row.createdAt, row.updatedAt])),
  };
}

/**
 * The rows with each project once (`sameProject`), in the order of their ids, and the rows left out with the one that
 * stands for them. The kept row is the one linked to the index, else the oldest: its id and its address do not change.
 */
export function oneRowPerProject(rows: readonly DirectoryRow[]): { rows: DirectoryRow[]; merged: MergedRow[] } {
  const groups: DirectoryRow[][] = [];
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    const key = row.defillamaSlug?.trim();
    const group = groups.find(
      (held) => held.some((other) => sameProject(other, row)) && !(key && held.some((other) => filled(other.defillamaSlug) && other.defillamaSlug?.trim() !== key))
    );
    if (group) group.push(row);
    else groups.push([row]);
  }
  const merged: MergedRow[] = [];
  const kept = groups.map((group) => {
    if (group.length === 1) return group[0];
    const stands = group.find((row) => filled(row.defillamaSlug)) ?? group[0];
    const others = group.filter((row) => row !== stands);
    merged.push(...others.map(({ id, title }) => ({ id, title, into: stands.id })));
    return merge([stands, ...others]);
  });
  return { rows: kept.sort((a, b) => a.id - b.id), merged };
}
