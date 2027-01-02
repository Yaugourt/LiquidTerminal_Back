jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.content.service', () => ({ prismaContent: {} }));
jest.mock('../../../src/core/cache.service', () => ({ cacheService: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/defillama/defillama-context.service', () => ({ DefiLlamaContextService: { getInstance: () => ({}) } }));

import { RETIRED_STABLECOIN_NAME } from '../../../src/constants/retired-stablecoin';
import { projectPageSchema, projectsDirectorySchema } from '../../../src/contracts/projects/catalogue';
import { assignSlugs, buildCatalogue, findBySlug, projectIndex, projectNeighbours, projectPeers, queryDirectory, seriesOf, type DirectoryQuery } from '../../../src/services/projects/projects.catalogue';
import { ProjectsCatalogueService } from '../../../src/services/projects/projects.catalogue.service';
import type { HistoryCopy } from '../../../src/services/projects/projects.history';
import type { SeriesCopy } from '../../../src/services/projects/projects.history.service';
import { byValueData, type DirectoryRead, type IndexRead } from '../../../src/services/projects/projects.overview';
import { searchableText, withoutRetiredMentions } from '../../../src/services/projects/projects.text';

const AUG14 = Date.UTC(2025, 7, 14, 9, 0);
const NOV1 = Date.UTC(2026, 10, 1, 19, 45);

const row = (id: number, title: string, extra: Partial<DirectoryRead['rows'][number]> = {}) => ({
  id,
  title,
  logo: null,
  website: null,
  createdAt: AUG14,
  updatedAt: AUG14,
  defillamaSlug: null,
  categoryIds: [1],
  ...extra,
});

const directory: DirectoryRead = {
  readAt: NOV1 + 1000,
  categories: [
    { id: 1, name: 'DEFI' },
    { id: 2, name: 'Meme' },
    { id: 3, name: 'Tools' },
  ],
  rows: [
    row(1, 'Lender', { defillamaSlug: 'lender', website: 'https://lender.xyz', twitter: 'x.com/lender', token: 'LND' }),
    row(2, 'Stable maker', { defillamaSlug: 'stable', desc: `Mints a dollar. Backs the retired ${RETIRED_STABLECOIN_NAME} coin.`, createdAt: NOV1 }),
    row(3, '$BOZO', { categoryIds: [2], website: 'http://bozo.example', telegram: '@bozo' }),
    row(4, 'Overview', { categoryIds: [3, 1], desc: 'A dashboard of perps.', createdAt: NOV1 }),
    row(5, 'Tiny pool', { defillamaSlug: 'tiny' }),
    row(6, 'Lender', { categoryIds: [] }),
  ],
};

const index: IndexRead = {
  readAt: NOV1 + 2000,
  stale: false,
  snapshot: [{ slug: 'stable-parent', name: 'Stable', category: 'CDP', hlTvl: 40e6, hlBorrowed: null, globalTvl: 90e6, monoChain: false, logo: null, memberSlugs: ['stable', 'stable-v2'] }],
  metrics: [
    { projectId: 1, slug: 'lender', hlTvl: 200e6, globalTvl: 200e6, hlRank: 1, category: null, categoryRank: 1, fees24h: 9300, feesRank24h: null },
    { projectId: 5, slug: 'tiny', hlTvl: 400, globalTvl: 400, hlRank: null, category: null, categoryRank: null, fees24h: null, feesRank24h: null },
  ],
};

/** The stored days of the two series, ending the day before the read: made up, to test the rule. */
const stored: HistoryCopy = { readAt: NOV1, to: '2026-10-31', spans: [], weekDays: ['2026-10-24', '2026-10-31'], usd: { lender: [250e6, 200e6], 'stable-parent': [32e6, 40e6] }, hype: [60, 61] };

const query = (extra: Partial<DirectoryQuery> = {}): DirectoryQuery => ({ q: '', category: null, data: 'all', sort: 'name', page: 1, limit: 50, ...extra });

describe('projects catalogue', () => {
  const catalogue = buildCatalogue(directory, index, stored, NOV1);

  it('gives each row one slug: reserved words and repeats take their id', () => {
    const slugs = assignSlugs(directory.rows);
    expect(slugs.get(1)).toBe('lender');
    expect(slugs.get(6)).toBe('lender-6');
    expect(slugs.get(4)).toBe('overview-4');
    expect(slugs.get(3)).toBe('bozo');
  });

  it('says why a row has no figure: not linked, under the floor, or with the figures and the products of a parent', () => {
    const states = Object.fromEntries(catalogue.entries.map((entry) => [entry.row.id, entry.row.index]));
    expect(states[3].state).toBe('not_linked');
    expect(states[5].state).toBe('under_floor');
    expect(states[5].hlTvl).toBeNull();
    expect(states[1]).toMatchObject({ state: 'figures', hlTvl: 200e6, change7d: null, change7dGap: 'not_stored', fees24h: 9300 });
    expect(states[2]).toMatchObject({ state: 'figures', hlTvl: 40e6, change7d: 0.25, change7dGap: null, products: 2 });
    expect(catalogue).toMatchObject({ linked: 3, withTvl: 2 });
  });

  it('writes links, the import day and the rows of that day, and never sends the description', () => {
    const lender = findBySlug(catalogue, 'lender');
    expect(lender).toMatchObject({ website: { host: 'lender.xyz', secure: true }, links: { x: 'https://x.com/lender' }, ticker: 'LND', addedDay: '2025-08-14', addedSameDay: 4 });
    expect(findBySlug(catalogue, 'bozo')).toMatchObject({ website: { secure: false }, links: { telegram: 'https://t.me/bozo' } });
    expect(JSON.stringify(catalogue.entries.map((entry) => entry.row))).not.toMatch(/Mints a dollar|dashboard of perps/);
  });

  it('drops the sentences that name the retired stablecoin before a search sees them', () => {
    expect(withoutRetiredMentions(`Mints a dollar. Backs the retired ${RETIRED_STABLECOIN_NAME} coin.`)).toBe('Mints a dollar.');
    expect(searchableText(['Stable maker', `Holds $${RETIRED_STABLECOIN_NAME}.`])).toBe('stable maker');
    expect(queryDirectory(catalogue, query({ q: RETIRED_STABLECOIN_NAME.toLowerCase() })).total).toBe(0);
    expect(queryDirectory(catalogue, query({ q: 'dollar' })).rows.map((r) => r.id)).toEqual([2]);
    expect(queryDirectory(catalogue, query({ q: 'perps dashboard' })).rows.map((r) => r.id)).toEqual([4]);
  });

  it('counts each filter from the rows, with the other filters applied', () => {
    const all = queryDirectory(catalogue, query());
    expect(all).toMatchObject({ total: 6, listed: 6, attached: { index: 3, none: 3, withFigures: 2 } });
    expect(all.categories).toEqual([{ label: 'DeFi', count: 4 }, { label: 'Meme', count: 1 }, { label: 'Tools', count: 1 }]);
    const linkedDefi = queryDirectory(catalogue, query({ category: 'defi', data: 'index' }));
    expect(linkedDefi.category).toEqual({ label: 'DeFi', unknown: false });
    expect(linkedDefi.rows.map((r) => r.id)).toEqual([1, 2, 5]);
    expect(linkedDefi.categories).toEqual([{ label: 'DeFi', count: 3 }]);
    expect(queryDirectory(catalogue, query({ category: 'Nope' }))).toMatchObject({ total: 0, category: { label: 'Nope', unknown: true } });
  });

  it('sorts from the first letter, by import day or by value, and pages for any N', () => {
    expect(queryDirectory(catalogue, query()).rows.map((r) => r.title)).toEqual(['$BOZO', 'Lender', 'Lender', 'Overview', 'Stable maker', 'Tiny pool']);
    expect(queryDirectory(catalogue, query({ sort: 'tvl' })).rows.slice(0, 2).map((r) => r.id)).toEqual([1, 2]);
    expect(queryDirectory(catalogue, query({ sort: 'added' })).rows.slice(0, 2).map((r) => r.id)).toEqual([4, 2]);
    const page = queryDirectory(catalogue, query({ limit: 25, page: 9 }));
    expect(page).toMatchObject({ page: 1, pages: 1 });
    const big = buildCatalogue({ ...directory, rows: Array.from({ length: 120 }, (_, k) => row(k + 1, `Row ${k + 1}`, { defillamaSlug: `row-${k + 1}` })) }, null, stored, NOV1);
    const second = queryDirectory(big, query({ limit: 50, page: 3 }));
    expect(second).toMatchObject({ total: 120, pages: 3, page: 3 });
    expect(second.rows).toHaveLength(20);
    expect(big.entries[0].row.index.state).toBe('not_read');
  });

  it('gives a project its rank among the linked rows with a figure, and its newest neighbours', () => {
    const stable = findBySlug(catalogue, 'stable-maker');
    expect(stable).not.toBeNull();
    expect(projectIndex(catalogue, stable!)).toMatchObject({ rank: 2, withTvl: 2, linked: 3 });
    const neighbours = projectNeighbours(catalogue, stable!);
    expect(neighbours.category).toBe('DeFi');
    expect(neighbours.rows[0].slug).toBe('overview-4');
    expect(neighbours.total).toBe(3);
  });

  it('gives every filtered row with a figure whatever the page, and counts the links listed by category', () => {
    const all = queryDirectory(catalogue, query({ limit: 25 }));
    expect(all.figures).toEqual([
      { slug: 'lender', title: 'Lender', hlTvl: 200e6, fees24h: 9300 },
      { slug: 'stable-maker', title: 'Stable maker', hlTvl: 40e6, fees24h: null },
    ]);
    expect(all.contacts.all).toEqual({ rows: 6, website: 2, x: 1, discord: 0, telegram: 1, index: 3 });
    expect(all.contacts.categories).toEqual([
      { label: 'DeFi', rows: 4, website: 1, x: 1, discord: 0, telegram: 0, index: 3 },
      { label: 'Meme', rows: 1, website: 1, x: 0, discord: 0, telegram: 1, index: 0 },
      { label: 'Tools', rows: 1, website: 0, x: 0, discord: 0, telegram: 0, index: 0 },
    ]);
    const meme = queryDirectory(catalogue, query({ category: 'Meme' }));
    expect([meme.figures, meme.contacts.all.rows]).toEqual([[], 1]);
  });

  it('lists every row that earns fees, with a TVL or not, the most first: the rows the Overview counts', () => {
    // The tiny pool is under the floor and the Overview row has no TVL at all: both earn fees.
    const earning: IndexRead = { ...index, metrics: [index.metrics[0], { ...index.metrics[1], fees24h: 12_000 }, { ...index.metrics[1], projectId: 2, slug: 'stable', hlTvl: null, fees24h: 0 }] };
    const rows = directory.rows.map((entry) => (entry.id === 4 ? { ...entry, defillamaSlug: 'fees-only' } : entry));
    const withFeesOnly: IndexRead = { ...earning, metrics: [...earning.metrics, { ...index.metrics[1], projectId: 4, slug: 'fees-only', hlTvl: null, fees24h: 1456 }] };
    const list = queryDirectory(buildCatalogue({ ...directory, rows }, withFeesOnly, stored, NOV1), query({ limit: 25 }));
    expect(list.earners).toEqual([
      { slug: 'tiny-pool', title: 'Tiny pool', hlTvl: null, fees24h: 12_000 },
      { slug: 'lender', title: 'Lender', hlTvl: 200e6, fees24h: 9300 },
      { slug: 'overview-4', title: 'Overview', hlTvl: null, fees24h: 1456 },
    ]);
    expect(list.earners).toHaveLength(byValueData({ ...directory, rows }, withFeesOnly, stored, NOV1).withFees);
    expect(list.change7dTo).toBe('2026-10-31');
  });

  it('sets a project beside the rows of its category that show a TVL, itself always among them', () => {
    const peers = projectPeers(catalogue, findBySlug(catalogue, 'stable-maker')!);
    expect(peers).toMatchObject({ category: 'DeFi', withFigure: 2, total: 4 });
    expect(peers.rows.map(({ rank, slug, self }) => [rank, slug, self])).toEqual([[1, 'lender', false], [2, 'stable-maker', true]]);
    expect(projectPeers(catalogue, findBySlug(catalogue, 'tiny-pool')!)).toEqual({ category: null, rows: [], withFigure: 0, total: 0 });
    // Past the limit the smallest leave, not the project: SYNTHETIC rows.
    const many = buildCatalogue(
      { ...directory, rows: Array.from({ length: 30 }, (_, k) => row(k + 1, `Row ${k + 1}`, { defillamaSlug: `row-${k + 1}` })) },
      { ...index, snapshot: [], metrics: Array.from({ length: 30 }, (_, k) => ({ ...index.metrics[0], projectId: k + 1, slug: `row-${k + 1}`, hlTvl: (30 - k) * 1e6 })) },
      stored,
      NOV1
    );
    const last = projectPeers(many, findBySlug(many, 'row-30')!);
    expect(last.rows).toHaveLength(12);
    expect(last.rows[11]).toMatchObject({ rank: 30, slug: 'row-30', self: true });
  });

  it('knows the series of a row, its own or its parent, and what that series has lent out', () => {
    const stable = findBySlug(catalogue, 'stable-maker')!;
    expect(seriesOf(catalogue, stable)).toBe('stable-parent');
    expect(seriesOf(catalogue, findBySlug(catalogue, 'bozo')!)).toBeNull();
    expect(projectIndex(catalogue, stable).borrowedUsd).toBeNull();
    const lending = buildCatalogue(directory, { ...index, snapshot: [{ ...index.snapshot[0], hlBorrowed: 12e6 }] }, stored, NOV1);
    expect(projectIndex(lending, findBySlug(lending, 'stable-maker')!).borrowedUsd).toBe(12e6);
  });

  it('answers the routes in their contracts, 404 for an unknown slug, 503 without the directory', async () => {
    const day = (n: number) => new Date(NOV1 + n * 86_400_000).toISOString().slice(0, 10);
    const history = { origin: 'third-party-index' as const, days: [day(-2), day(-1)], tvlUsd: [41e6, 40e6], inHype: [null, 6e5] };
    const loadSeries = jest.fn(async (_slug: string): Promise<SeriesCopy> => ({ readAt: NOV1, history }));
    const now = () => NOV1;
    const loadHistory = async () => stored;
    const service = new ProjectsCatalogueService({ readDirectory: async () => directory, readIndex: async () => index, loadHistory, loadSeries, now }, false);
    const page = await service.directory(query());
    expect(projectsDirectorySchema.safeParse(JSON.parse(page!.json).data).success).toBe(true);
    const project = await service.project('lender');
    expect(project).not.toBe('missing');
    expect(projectPageSchema.safeParse(JSON.parse((project as { json: string }).json).data).success).toBe(true);
    expect(await service.project('no-such-row')).toBe('missing');
    // The stored days: asked for the series of the index, never for the address; nothing is asked for a row without one.
    const blockOf = async (slug: string) => JSON.parse((await service.project(slug) as { json: string }).json).data.history;
    loadSeries.mockClear();
    expect(await blockOf('bozo')).toMatchObject({ status: 'unavailable', reasons: ['PROJECTS_HISTORY_NO_SERIES'] });
    expect(loadSeries).not.toHaveBeenCalled();
    expect(await blockOf('stable-maker')).toMatchObject({ status: 'ok', readAt: NOV1, source: ['hyperliquid'], data: history });
    expect(loadSeries).toHaveBeenCalledWith('stable-parent');
    loadSeries.mockResolvedValueOnce({ readAt: NOV1, history: null });
    expect(await blockOf('stable-maker')).toMatchObject({ status: 'unavailable', reasons: ['PROJECTS_HISTORY_NO_DAYS'] });
    // A read that failed is an error, not days that do not exist.
    loadSeries.mockRejectedValueOnce(new Error('down'));
    expect(await blockOf('stable-maker')).toMatchObject({ status: 'unavailable', reasons: ['PROJECTS_HISTORY_NOT_READ'] });
    const off = new ProjectsCatalogueService({ readDirectory: async () => directory, readIndex: async () => index, loadHistory: async () => null, loadSeries: async () => ({ readAt: NOV1, history: null }), daysStored: () => false, now }, false);
    expect(JSON.parse((await off.project('stable-maker') as { json: string }).json).data.history.reasons).toEqual(['PROJECTS_HISTORY_OFF']);
    const unread = new ProjectsCatalogueService({ readDirectory: async () => directory, readIndex: async () => index, loadHistory: async () => { throw new Error('down'); }, loadSeries, now }, false);
    expect(JSON.parse((await unread.project('stable-maker') as { json: string }).json).data.index.data).toMatchObject({ change7dTo: null, index: { hlTvl: 40e6, change7d: null, change7dGap: 'not_read' } });
    // The time is that of the index itself, and a copy whose refresh failed says so on the blocks that show its figures.
    const old = new ProjectsCatalogueService({ readDirectory: async () => directory, readIndex: async () => ({ ...index, readAt: NOV1 - 900_000, stale: true }), loadHistory, loadSeries, now }, false);
    const aged = JSON.parse((await old.project('lender') as { json: string }).json).data;
    expect(projectPageSchema.safeParse(aged).success).toBe(true);
    for (const block of [aged.index, aged.peers]) expect(block).toMatchObject({ status: 'stale', readAt: NOV1 - 900_000, reasons: ['PROJECTS_INDEX_STALE'] });
    expect(aged.facts).toMatchObject({ status: 'ok', readAt: directory.readAt });
    const agedList = JSON.parse((await old.directory(query()))!.json).data;
    expect(agedList.asOf).toEqual({ directoryAt: directory.readAt, indexAt: NOV1 - 900_000 });
    expect(agedList.list).toMatchObject({ status: 'stale', readAt: directory.readAt, reasons: ['PROJECTS_INDEX_STALE'] });
    expect(projectsDirectorySchema.safeParse(agedList).success).toBe(true);
    const noIndex = new ProjectsCatalogueService({ readDirectory: async () => directory, readIndex: async () => { throw new Error('down'); }, loadHistory, loadSeries, now }, false);
    const partial = JSON.parse((await noIndex.directory(query()))!.json).data;
    expect(partial.list).toMatchObject({ status: 'partial', reasons: ['PROJECTS_INDEX_UNAVAILABLE'] });
    const down = new ProjectsCatalogueService({ readDirectory: async () => { throw new Error('db'); }, readIndex: async () => index, loadHistory, loadSeries, now }, false);
    expect(await down.directory(query())).toBeNull();
    expect(await down.project('lender')).toBeNull();
  });
});
