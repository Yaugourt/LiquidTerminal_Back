/**
 * A project typed twice, as the old routes and the project addresses give it: nothing a visitor could find under the
 * second spelling is lost when the lists keep one row. The rows are two real pairs of the copy of 7 December and some MADE
 * UP ones, in a table held in memory: the real repositories run on it, their `where` evaluated row by row.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/defillama/defillama-context.service', () => ({ DefiLlamaContextService: {} }));
jest.mock('../../../src/core/cache.service', () => ({
  cacheService: { getOrSet: async (_key: string, read: () => Promise<unknown>) => read() },
}));

interface Row { id: number; title: string; desc: string; logo: string; website: string | null; token: string | null; twitter: string | null; discord: null; telegram: null; defillamaSlug: string | null; createdAt: Date; updatedAt: Date; categories: Array<{ categoryId: number; category: { id: number; name: string } }> }
type Where = { AND?: Where[]; OR?: Where[]; id?: number | { in?: number[]; notIn?: number[] }; title?: string | { contains: string }; desc?: { contains: string }; categories?: { some: { categoryId: { in: number[] } } } };
const table: { rows: Row[] } = { rows: [] };
const contains = (value: string, asked: { contains: string }) => value.toLowerCase().includes(asked.contains.toLowerCase());
function holds(row: Row, where: Where = {}): boolean {
  const { AND, OR, id, title, desc, categories, ...unknown } = where;
  if (Object.keys(unknown).length > 0) throw new Error(`where not evaluated: ${Object.keys(unknown).join(', ')}`);
  if (AND && !AND.every((part) => holds(row, part))) return false;
  if (OR && !OR.some((part) => holds(row, part))) return false;
  if (typeof id === 'number' && row.id !== id) return false;
  if (typeof id === 'object' && ((id.in && !id.in.includes(row.id)) || (id.notIn && id.notIn.includes(row.id)))) return false;
  if (typeof title === 'string' ? row.title !== title : title && !contains(row.title, title)) return false;
  if (desc && !contains(row.desc, desc)) return false;
  return !categories || row.categories.some((link) => categories.some.categoryId.in.includes(link.categoryId));
}
const NAMES: Record<number, string> = { 1: 'Bridge', 2: 'Community', 3: 'Meme' };
jest.mock('../../../src/core/prisma.content.service', () => {
  const content = {
    project: {
      findMany: async ({ where, skip = 0, take }: { where?: Where; skip?: number; take?: number }) => table.rows.filter((row) => holds(row, where)).slice(skip, take === undefined ? undefined : skip + take),
      count: async ({ where }: { where?: Where }) => table.rows.filter((row) => holds(row, where)).length,
      findUnique: async ({ where }: { where: { id: number } }) => table.rows.find((row) => row.id === where.id) ?? null,
    },
    projectCategory: { findMany: async ({ where }: { where: { projectId: number } }) => table.rows.find((row) => row.id === where.projectId)?.categories ?? [] },
    category: {
      findMany: async () => Object.entries(NAMES).map(([id, name]) => ({ id: Number(id), name })),
      findUnique: async ({ where }: { where: { id: number } }) => (NAMES[where.id] ? { id: where.id, name: NAMES[where.id], projects: table.rows.filter((row) => row.categories.some((link) => link.categoryId === where.id)).map((project) => ({ projectId: project.id, categoryId: where.id, project })) } : null),
    },
  };
  return { prismaContent: content };
});
jest.mock('../../../src/repositories', () => {
  const { PrismaProjectRepository } = jest.requireActual('../../../src/repositories/prisma/prisma.project.repository');
  const { PrismaCategoryRepository } = jest.requireActual('../../../src/repositories/prisma/prisma.category.repository');
  return { projectRepository: new PrismaProjectRepository(), categoryRepository: new PrismaCategoryRepository() };
});

import { groupProjects, sameProject } from '../../../src/services/project/project-identity';
import { CategoryService } from '../../../src/services/project/category.service';
import { ProjectService } from '../../../src/services/project/project.service';
import { buildCatalogue, findBySlug, queryDirectory } from '../../../src/services/projects/projects.catalogue';
import { readDirectory } from '../../../src/services/projects/projects.overview.service';

const AUG14 = new Date('2025-08-14T09:00:00Z');
const row = (id: number, title: string, categoryIds: number[], extra: Partial<Row> = {}): Row => ({
  id, title, desc: 'A project.', logo: `${id}.jpg`, website: null, token: null, twitter: null, discord: null, telegram: null, defillamaSlug: null, createdAt: AUG14, updatedAt: AUG14, categories: categoryIds.map((categoryId) => ({ categoryId, category: { id: categoryId, name: NAMES[categoryId] } })), ...extra,
});
const PAIRS = [
  row(5, 'Catalyst Builders DAO', [3], { twitter: 'https://x.com/CBD_HL' }),
  row(82, 'Across', [1], { website: 'https://across.to/', twitter: 'https://x.com/AcrossProtocol', token: 'ACX', defillamaSlug: 'across' }),
  row(215, 'Across Protocol', [1], { twitter: 'https://x.com/AcrossProtocol/' }),
  row(224, 'Catalyst Builders DAO (CBD)', [2], { twitter: 'https://x.com/CBD_HL' }),
];
/** MADE UP: the first row of the pair has no category, the second has one. */
const NO_CATEGORY = [row(400, 'Ferry', [], { twitter: '@ferry' }), row(401, 'Ferry Protocol', [1], { twitter: '@ferry', token: 'FRY' })];
const projects = new ProjectService();
const list = async (query: Record<string, unknown>) => (await projects.getList({ limit: '50', ...query } as never)) as unknown as { data: Array<{ id: number; categories: Array<{ id: number }>; alsoKnownAs?: string[] }>; pagination: { total: number } };
const ids = (rows: ReadonlyArray<{ id: number }>) => rows.map((entry) => entry.id);
const directory = async () => buildCatalogue(await readDirectory(), null, null, AUG14.getTime());
const searched = async (q: string, category: string | null = null) => ids(queryDirectory(await directory(), { q, category, data: 'all', sort: 'name', page: 1, limit: 50 }).rows);

beforeEach(() => {
  table.rows = [...PAIRS, ...NO_CATEGORY];
});

describe('a project typed twice stays found', () => {
  it('by the number of either row, and by either address', async () => {
    const catalogue = await directory();
    expect(['82', '215', 'across', 'across-protocol'].map((slug) => findBySlug(catalogue, slug)?.id)).toEqual([82, 82, 82, 82]);
    expect(catalogue.entries.map(({ row: entry }) => [entry.id, entry.mergedIds])).toEqual([[5, [224]], [82, [215]], [400, [401]]]);
    expect(findBySlug(catalogue, '999')).toBeNull();
    // A project whose name is a number keeps its address.
    table.rows = [...PAIRS, row(7, '82', [1])];
    expect(findBySlug(await directory(), '82')?.id).toBe(7);
  });

  it('by its second name or its second ticker, in the Directory', async () => {
    expect(await searched('Across Protocol')).toEqual([82]);
    expect(await searched('cbd')).toEqual([5]);
    expect(await searched('fry')).toEqual([400]);
    expect(await searched('catalyst bridge')).toEqual([]);
  });

  it('by its second name in the old list, the page and its total', async () => {
    for (const [search, want] of [['across protocol', [82]], ['CBD', [5]], ['ferry', [400]], ['nobody', []]] as const) {
      const got = await list({ search });
      expect([search, ids(got.data), got.pagination.total]).toEqual([search, want, want.length]);
    }
    // The names come with the rows: the old pages filter what they received.
    expect((await list({})).data.map((entry) => [entry.id, entry.alsoKnownAs])).toEqual([[5, ['Catalyst Builders DAO (CBD)']], [82, ['Across Protocol']], [400, ['Ferry Protocol']]]);
  });

  it('in the category only its second row has, the same rows in the Directory, the old list and the category route', async () => {
    expect(await searched('', 'Bridge')).toEqual([82, 400]);
    const old = await list({ categoryIds: '1' });
    expect([ids(old.data), old.pagination.total]).toEqual([[82, 400], 2]);
    expect(old.data[1].categories).toMatchObject([{ id: 1 }]);
    const route = (await new CategoryService().getCategoryWithProjects(1)) as unknown as { projects: Array<{ projectId: number; project: { id: number; title: string } }> };
    expect(route.projects.map((link) => [link.projectId, link.project.id, link.project.title])).toEqual([[82, 82, 'Across'], [400, 400, 'Ferry']]);
    // The first row says its category: the second one's is not added (Catalyst: Meme, then Community).
    expect([await searched('', 'Community'), ids((await list({ categoryIds: '2' })).data)]).toEqual([[], []]);
    // Both filters at once, each met by another row of the project.
    expect(ids((await list({ categoryIds: '1', search: 'ferry protocol' })).data)).toEqual([400]);
  });
});

/** All MADE UP, to test the rule. */
describe('which rows are one project', () => {
  const groups = (rows: Row[]) => groupProjects(rows).map(({ kept, others }) => [kept.id, ...ids(others)]);

  it('joins two rows that only a third one links, whatever their order', () => {
    const account = row(1, 'Relay', [1], { twitter: '@relay' });
    const site = row(2, 'Relay Protocol', [1], { website: 'https://relay.example' });
    const both = row(3, 'Relay.xyz', [1], { twitter: '@relay', website: 'https://relay.example' });
    expect(groups([account, site, both])).toEqual([[1, 2, 3]]);
    expect(groups([both, { ...account, id: 4 }, { ...site, id: 5 }])).toEqual([[3, 4, 5]]);
    // Two keys of the index are two projects: the link joins the first and leaves the other.
    expect(groups([{ ...account, defillamaSlug: 'relay-a' }, { ...site, defillamaSlug: 'relay-b' }, both])).toEqual([[1, 3], [2]]);
  });

  it('keeps two products of one team apart, even beside a row with the bare name', () => {
    const [exchange, finance] = [row(2, 'Foo Exchange', [1], { twitter: '@foo' }), row(3, 'Foo Finance', [1], { twitter: '@foo' })];
    expect(sameProject(exchange, finance)).toBe(false);
    expect(groups([exchange, finance])).toEqual([[2], [3]]);
    expect(groups([row(1, 'Foo', [1], { twitter: '@foo' }), exchange, finance])).toEqual([[1, 2], [3]]);
    // One word written two ways, or a word that names no product, is a spelling.
    expect(sameProject(finance, row(4, 'Foo Fi', [1], { twitter: '@foo' }))).toBe(true);
    expect(sameProject(finance, row(4, 'Foo Protocol', [1], { twitter: '@foo' }))).toBe(true);
    // The same key of the index is one project whatever the words say: its figures would count twice.
    expect(sameProject({ ...exchange, defillamaSlug: 'foo' }, { ...finance, defillamaSlug: 'foo' })).toBe(true);
  });
});
