import { PROJECTS_NEIGHBOURS, PROJECTS_PEERS, PROJECTS_RESERVED_SLUGS, PROJECTS_TVL_FLOOR_USD } from '../../constants/projects';
import type {
  CatalogueIndex,
  CatalogueRow,
  DirectoryContacts,
  DirectoryData,
  DirectoryList,
  DirectorySort,
  ProjectFacts,
  ProjectIndex,
  ProjectNeighbours,
  ProjectPeers,
} from '../../contracts/projects/catalogue';
import { categoryLabel } from './projects.categories';
import { weekChanges, type StoredDays, type WeekChange } from './projects.history';
import { earnsFees, entryOf, type DirectoryRead, type IndexRead } from './projects.overview';
import { queryWords, searchableText } from './projects.text';

/**
 * The catalogue the Directory and the project pages read: every directory row with its slug, its links, its import
 * day and what the third-party index gives it. Pure: the service reads the inputs and caches the result.
 */

/** A row with what only the back uses: the text a search runs on (never sent). */
export interface CatalogueEntry {
  row: CatalogueRow;
  search: string;
  /** The series of the index the row's key belongs to (its own, or its parent's), and what that series has lent out. */
  series: string | null;
  borrowedUsd: number | null;
}

export interface Catalogue {
  directoryAt: number;
  indexAt: number | null;
  /** The copy of the index is older than its TTL: a refresh failed. */
  indexStale: boolean;
  entries: CatalogueEntry[];
  /** Linked rows (a key typed on the row), and those that show a figure. */
  linked: number;
  withTvl: number;
  /** The last day of every change over 7 days, and whether the stored days failed to be read. */
  change7dTo: string | null;
  daysNotRead: boolean;
  /** The address of a row left out as another spelling of a project, to the address of that project. */
  aliases: Array<{ slug: string; into: string }>;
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
function indexOf(slug: string | null, projectId: number, index: IndexRead | null, changeOf: (series: string | null) => WeekChange): CatalogueIndex {
  if (!slug) return notIndexed('not_linked');
  if (!index) return notIndexed('not_read');
  const metric = index.metrics.find((entry) => entry.projectId === projectId) ?? null;
  const entry = entryOf(index.snapshot, slug);
  const hlTvl = metric?.hlTvl ?? entry?.hlTvl ?? null;
  const fees24h = metric?.fees24h ?? null;
  const products = entry ? Math.max(1, entry.memberSlugs.length) : null;
  if (hlTvl === null) return { ...notIndexed('not_reported'), fees24h, products };
  if (hlTvl < PROJECTS_TVL_FLOOR_USD) return { ...notIndexed('under_floor'), fees24h, products };
  return { state: 'figures', hlTvl, ...changeOf(entry?.slug ?? null), fees24h, products };
}

/** The catalogue from one read of the directory and, when they could be read, one of the index and the days we store. */
export function buildCatalogue(directory: DirectoryRead, index: IndexRead | null, history: StoredDays, now: number): Catalogue {
  const changes = weekChanges(history, now);
  const labelOfId = new Map(directory.categories.map((category) => [category.id, categoryLabel(category.name)]));
  const merged = directory.merged ?? [];
  // Over the rows left out too, so that no address moves.
  const slugs = assignSlugs([...directory.rows, ...merged]);
  const aliases = merged.map((row) => ({ slug: slugs.get(row.id) as string, into: slugs.get(row.into) as string }));
  const sameDay = new Map<string, number>();
  for (const row of directory.rows) sameDay.set(dayOf(row.createdAt), (sameDay.get(dayOf(row.createdAt)) ?? 0) + 1);
  let linked = 0;
  let withTvl = 0;
  const entries = directory.rows.map((source): CatalogueEntry => {
    const key = clean(source.defillamaSlug);
    if (key) linked += 1;
    const idx = indexOf(key, source.id, index, changes.of);
    if (idx.state === 'figures') withTvl += 1;
    const categories = [...new Set(source.categoryIds.map((id) => labelOfId.get(id)).filter((label): label is string => label !== undefined))].sort((a, b) => a.localeCompare(b));
    const ticker = clean(source.token);
    const others = merged.filter((other) => other.into === source.id);
    const row: CatalogueRow = {
      id: source.id,
      mergedIds: others.map((other) => other.id),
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
    const entry = key && index ? entryOf(index.snapshot, key) : null;
    return { row, search: searchableText([source.title, ticker, source.desc ?? null, ...others.flatMap((other) => [other.title, other.token])]), series: entry?.slug ?? null, borrowedUsd: entry?.hlBorrowed ?? null };
  });
  return { directoryAt: directory.readAt, indexAt: index?.readAt ?? null, indexStale: index?.stale ?? false, entries, linked, withTvl, change7dTo: changes.to, daysNotRead: history === 'not_read', aliases };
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

type FiguredRow = CatalogueRow & { index: CatalogueIndex & { hlTvl: number } };
/** The rows that show a TVL, the largest first. */
const withFigure = (rows: readonly CatalogueRow[]): FiguredRow[] =>
  rows.filter((row): row is FiguredRow => row.index.state === 'figures' && row.index.hlTvl !== null).sort((a, b) => b.index.hlTvl - a.index.hlTvl || a.id - b.id);

/** The rows that earn fees, the most first, with a TVL or not. */
const withFees = (rows: readonly CatalogueRow[]): DirectoryList['earners'] =>
  rows
    .flatMap(({ id, slug, title, index: { hlTvl, fees24h } }) => (earnsFees(fees24h) ? [{ id, slug, title, hlTvl, fees24h }] : []))
    .sort((a, b) => b.fees24h - a.fees24h || a.id - b.id)
    .map(({ id: _id, ...row }) => row);

const contactsOf = (rows: readonly CatalogueRow[]): DirectoryContacts => {
  const count = (has: (row: CatalogueRow) => boolean) => rows.filter(has).length;
  return {
    rows: rows.length,
    website: count((row) => row.website !== null),
    x: count((row) => row.links.x !== null),
    discord: count((row) => row.links.discord !== null),
    telegram: count((row) => row.links.telegram !== null),
    index: count((row) => row.index.state !== 'not_linked'),
  };
};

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
  const byCategory = [...new Set(kept.flatMap((row) => row.categories))].map((name) => ({ label: name, ...contactsOf(kept.filter((row) => row.categories.includes(name))) }));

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
    figures: withFigure(kept).map((row) => ({ slug: row.slug, title: row.title, hlTvl: row.index.hlTvl, fees24h: row.index.fees24h })),
    earners: withFees(kept),
    change7dTo: catalogue.change7dTo,
    contacts: { all: contactsOf(kept), categories: byCategory.sort((a, b) => b.rows - a.rows || a.label.localeCompare(b.label)) },
  };
}

/** The row of a slug or of a number, or null. Those of a row left out give the project it is. */
export function findBySlug(catalogue: Catalogue, slug: string): CatalogueRow | null {
  const asked = slug.toLowerCase();
  const own = catalogue.aliases.find((alias) => alias.slug === asked)?.into ?? asked;
  const rows = catalogue.entries.map((entry) => entry.row);
  // A name can be a number: the slug first.
  return rows.find((row) => row.slug === own) ?? rows.find((row) => [row.id, ...row.mergedIds].some((id) => String(id) === asked)) ?? null;
}

export function projectFacts(row: CatalogueRow): ProjectFacts {
  return { row, sectionLinks: [] };
}

const entryById = (catalogue: Catalogue, id: number) => catalogue.entries.find((entry) => entry.row.id === id) ?? null;

/** The series of the index a row's stored days are kept under, or null. */
export const seriesOf = (catalogue: Catalogue, row: CatalogueRow): string | null => entryById(catalogue, row.id)?.series ?? null;

/**
 * The row beside those of one of its categories that show a TVL: the category with the most of them (the first, A to Z, on
 * a tie). Past `PROJECTS_PEERS` rows the smallest leave, never the row itself. A row without a TVL has no size to compare.
 */
export function projectPeers(catalogue: Catalogue, row: CatalogueRow): ProjectPeers {
  if (row.index.state !== 'figures' || row.categories.length === 0) return { category: null, rows: [], withFigure: 0, total: 0 };
  const all = catalogue.entries.map((entry) => entry.row);
  const groups = row.categories.map((category) => {
    const rows = all.filter((entry) => entry.categories.includes(category));
    return { category, total: rows.length, figured: withFigure(rows) };
  });
  const { category, total, figured } = groups.reduce((best, group) => (group.figured.length > best.figured.length ? group : best));
  const ranked = figured.map((entry, index) => ({ rank: index + 1, slug: entry.slug, title: entry.title, logo: entry.logo, hlTvl: entry.index.hlTvl, fees24h: entry.index.fees24h, self: entry.id === row.id }));
  const first = ranked.slice(0, PROJECTS_PEERS);
  const self = ranked.find((entry) => entry.self);
  const rows = self && !first.includes(self) ? [...first.slice(0, PROJECTS_PEERS - 1), self] : first;
  return { category, rows, withFigure: figured.length, total };
}

/** The row's figures in the index with its rank among the linked projects that show one. */
export function projectIndex(catalogue: Catalogue, row: CatalogueRow): ProjectIndex {
  const ranked = catalogue.entries
    .map((entry) => entry.row)
    .filter((entry) => entry.index.state === 'figures')
    .sort((a, b) => (b.index.hlTvl ?? 0) - (a.index.hlTvl ?? 0) || a.id - b.id);
  const position = ranked.findIndex((entry) => entry.id === row.id);
  return { index: row.index, rank: position < 0 ? null : position + 1, withTvl: catalogue.withTvl, linked: catalogue.linked, floorUsd: PROJECTS_TVL_FLOOR_USD, borrowedUsd: entryById(catalogue, row.id)?.borrowedUsd ?? null, change7dTo: catalogue.change7dTo };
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
