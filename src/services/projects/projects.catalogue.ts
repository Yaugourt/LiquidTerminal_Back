import { PROJECTS_NEIGHBOURS, PROJECTS_RESERVED_SLUGS, PROJECTS_TVL_FLOOR_USD } from '../../constants/projects';
import type {
  CatalogueIndex,
  CatalogueRow,
  DirectoryData,
  DirectoryList,
  DirectorySort,
  ProjectFacts,
  ProjectIndex,
  ProjectNeighbours,
} from '../../contracts/projects/catalogue';
import { categoryLabel } from './projects.categories';
import { entryOf, type DirectoryRead, type IndexRead } from './projects.overview';
import { queryWords, searchableText } from './projects.text';

/**
 * The catalogue the Directory and the project pages read: every directory row with its slug, its links, its import
 * day and what the third-party index gives it. Pure: the service reads the inputs and caches the result.
 */

/** A row with what only the back uses: the text a search runs on (never sent). */
export interface CatalogueEntry {
  row: CatalogueRow;
  search: string;
}

export interface Catalogue {
  directoryAt: number;
  indexAt: number | null;
  entries: CatalogueEntry[];
  /** Linked rows (a key typed on the row), and those that show a figure. */
  linked: number;
  withTvl: number;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** `Hyperliquid Names` gives `hyperliquid-names`; accents dropped, anything else a dash. */
export function slugify(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * One slug per row, stable while titles stay: the lowest id keeps the plain slug, a later row with the same one (or a
 * reserved word, or no letter at all) gets its id appended.
 */
export function assignSlugs(rows: ReadonlyArray<{ id: number; title: string }>): Map<number, string> {
  const taken = new Set<string>(PROJECTS_RESERVED_SLUGS);
  const slugs = new Map<number, string>();
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    const base = slugify(row.title) || 'project';
    const slug = taken.has(base) ? `${base}-${row.id}` : base;
    taken.add(slug);
    slugs.set(row.id, slug);
  }
  return slugs;
}

const clean = (value: string | null | undefined): string | null => {
  const text = value?.trim() ?? '';
  return text === '' ? null : text;
};

/** A website as a link: its address, the host to print, and whether it is served over https (null: not said). */
export function websiteOf(value: string | null | undefined): CatalogueRow['website'] {
  const text = clean(value);
  if (!text) return null;
  try {
    const typed = /^https?:\/\//i.test(text);
    const url = new URL(typed ? text : `https://${text}`);
    // Without a scheme the row does not say how the site is served: unknown, not secure.
    return { url: url.toString(), host: url.host.replace(/^www\./, ''), secure: typed ? url.protocol === 'https:' : null };
  } catch {
    return null;
  }
}

/** A social link as typed by a moderator: a full address, or a handle turned into one. */
function linkOf(value: string | null | undefined, base: string): string | null {
  const text = clean(value);
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return text;
  if (/^[\w.-]+\.[a-z]{2,}\//i.test(text)) return `https://${text}`;
  return `${base}${text.replace(/^@/, '')}`;
}

const notIndexed = (state: CatalogueIndex['state']): CatalogueIndex => ({ state, hlTvl: null, change7d: null, change7dGap: null, fees24h: null, products: null });

/** What the index gives one row. A row without a key is not linked; without an index read it is not read. */
function indexOf(slug: string | null, projectId: number, index: IndexRead | null): CatalogueIndex {
  if (!slug) return notIndexed('not_linked');
  if (!index) return notIndexed('not_read');
  const metric = index.metrics.find((entry) => entry.projectId === projectId) ?? null;
  const entry = entryOf(index.snapshot, slug);
  const hlTvl = metric?.hlTvl ?? entry?.hlTvl ?? null;
  const fees24h = metric?.fees24h ?? null;
  const products = entry ? Math.max(1, entry.memberSlugs.length) : null;
  if (hlTvl === null) return { ...notIndexed('not_reported'), fees24h, products };
  if (hlTvl < PROJECTS_TVL_FLOOR_USD) return { ...notIndexed('under_floor'), fees24h, products };
  const change = metric?.change7d ?? entry?.change7d ?? null;
  return {
    state: 'figures',
    hlTvl,
    change7d: change === null ? null : change / 100,
    change7dGap: change !== null ? null : entry && !entry.monoChain ? 'several_chains' : 'not_reported',
    fees24h,
    products,
  };
}

/** The catalogue from one read of the directory and, when it could be read, one of the index. */
export function buildCatalogue(directory: DirectoryRead, index: IndexRead | null): Catalogue {
  const labelOfId = new Map(directory.categories.map((category) => [category.id, categoryLabel(category.name)]));
  const slugs = assignSlugs(directory.rows);
  const sameDay = new Map<string, number>();
  for (const row of directory.rows) sameDay.set(dayOf(row.createdAt), (sameDay.get(dayOf(row.createdAt)) ?? 0) + 1);
  let linked = 0;
  let withTvl = 0;
  const entries = directory.rows.map((source): CatalogueEntry => {
    const key = clean(source.defillamaSlug);
    if (key) linked += 1;
    const idx = indexOf(key, source.id, index);
    if (idx.state === 'figures') withTvl += 1;
    const categories = [...new Set(source.categoryIds.map((id) => labelOfId.get(id)).filter((label): label is string => label !== undefined))].sort((a, b) => a.localeCompare(b));
    const ticker = clean(source.token);
    const row: CatalogueRow = {
      id: source.id,
      slug: slugs.get(source.id) as string,
      title: source.title,
      logo: clean(source.logo),
      categories,
      website: websiteOf(source.website),
      links: { x: linkOf(source.twitter, 'https://x.com/'), discord: linkOf(source.discord, 'https://discord.gg/'), telegram: linkOf(source.telegram, 'https://t.me/') },
      ticker,
      addedDay: dayOf(source.createdAt),
      addedSameDay: sameDay.get(dayOf(source.createdAt)) ?? 1,
      index: idx,
    };
    return { row, search: searchableText([source.title, ticker, source.desc ?? null]) };
  });
  return { directoryAt: directory.readAt, indexAt: index?.readAt ?? null, entries, linked, withTvl };
}

/** The sort key of a name: from its first letter or digit, so `$BOZO` sorts under B. */
export const nameKey = (title: string) => title.replace(/^[^\p{L}\p{N}]+/u, '').toLocaleLowerCase('en');

export interface DirectoryQuery {
  q: string;
  category: string | null;
  data: DirectoryData;
  sort: DirectorySort;
  page: number;
  limit: number;
}

const matches = (entry: CatalogueEntry, words: readonly string[]) => words.every((word) => entry.search.includes(word));
const inCategory = (entry: CatalogueEntry, label: string | null) => label === null || entry.row.categories.includes(label);
const hasData = (entry: CatalogueEntry, data: DirectoryData) =>
  data === 'all' || (data === 'index' ? entry.row.index.state !== 'not_linked' : entry.row.index.state === 'not_linked');

/** One page of the Directory with the counts of each filter, every count computed from the rows. */
export function queryDirectory(catalogue: Catalogue, query: DirectoryQuery): DirectoryList {
  const words = queryWords(query.q);
  const labels = new Set(catalogue.entries.flatMap((entry) => entry.row.categories));
  const asked = query.category === null ? null : [...labels].find((label) => label.toLowerCase() === query.category?.toLowerCase()) ?? null;
  const category = query.category === null ? null : { label: asked ?? query.category, unknown: asked === null };
  const label = category === null ? null : category.unknown ? '\u0000' : category.label;

  const searched = catalogue.entries.filter((entry) => matches(entry, words));
  const categoryCounts = new Map<string, number>();
  for (const entry of searched) {
    if (!hasData(entry, query.data)) continue;
    for (const name of entry.row.categories) categoryCounts.set(name, (categoryCounts.get(name) ?? 0) + 1);
  }
  const inScope = searched.filter((entry) => inCategory(entry, label));
  const attached = {
    index: inScope.filter((entry) => entry.row.index.state !== 'not_linked').length,
    none: inScope.filter((entry) => entry.row.index.state === 'not_linked').length,
    withFigures: inScope.filter((entry) => entry.row.index.state === 'figures').length,
  };
  const kept = inScope.filter((entry) => hasData(entry, query.data)).map((entry) => entry.row);

  const sortCategory = (row: CatalogueRow) => (label && row.categories.includes(label) ? label : row.categories[0] ?? '\uffff');
  const byName = (a: CatalogueRow, b: CatalogueRow) => nameKey(a.title).localeCompare(nameKey(b.title)) || a.id - b.id;
  const order: Record<DirectorySort, (a: CatalogueRow, b: CatalogueRow) => number> = {
    name: byName,
    added: (a, b) => b.addedDay.localeCompare(a.addedDay) || byName(a, b),
    category: (a, b) => sortCategory(a).localeCompare(sortCategory(b)) || byName(a, b),
    tvl: (a, b) => (b.index.hlTvl ?? -1) - (a.index.hlTvl ?? -1) || byName(a, b),
  };
  kept.sort(order[query.sort]);

  const pages = Math.max(1, Math.ceil(kept.length / query.limit));
  const page = Math.min(Math.max(1, query.page), pages);
  return {
    rows: kept.slice((page - 1) * query.limit, page * query.limit),
    total: kept.length,
    listed: catalogue.entries.length,
    page,
    pages,
    limit: query.limit,
    sort: query.sort,
    query: query.q,
    category,
    data: query.data,
    categories: [...categoryCounts.entries()].map(([name, n]) => ({ label: name, count: n })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    attached,
  };
}

/** The row of a slug, or null. */
export const findBySlug = (catalogue: Catalogue, slug: string) => catalogue.entries.find((entry) => entry.row.slug === slug.toLowerCase())?.row ?? null;

export function projectFacts(row: CatalogueRow): ProjectFacts {
  return { row, sectionLinks: [] };
}

/** The row's figures in the index with its rank among the linked projects that show one. */
export function projectIndex(catalogue: Catalogue, row: CatalogueRow): ProjectIndex {
  const ranked = catalogue.entries
    .map((entry) => entry.row)
    .filter((entry) => entry.index.state === 'figures')
    .sort((a, b) => (b.index.hlTvl ?? 0) - (a.index.hlTvl ?? 0) || a.id - b.id);
  const position = ranked.findIndex((entry) => entry.id === row.id);
  return { index: row.index, rank: position < 0 ? null : position + 1, withTvl: catalogue.withTvl, linked: catalogue.linked, floorUsd: PROJECTS_TVL_FLOOR_USD };
}

/** The most recently added rows of the row's first category (A to Z), itself excluded. */
export function projectNeighbours(catalogue: Catalogue, row: CatalogueRow): ProjectNeighbours {
  const category = row.categories[0] ?? null;
  if (category === null) return { category: null, rows: [], total: 0 };
  const same = catalogue.entries.map((entry) => entry.row).filter((entry) => entry.id !== row.id && entry.categories.includes(category));
  same.sort((a, b) => b.addedDay.localeCompare(a.addedDay) || nameKey(a.title).localeCompare(nameKey(b.title)));
  return {
    category,
    rows: same.slice(0, PROJECTS_NEIGHBOURS).map((entry) => ({ slug: entry.slug, title: entry.title, logo: entry.logo, addedDay: entry.addedDay })),
    total: same.length,
  };
}
