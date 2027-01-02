/**
 * One row per project, on the six pairs the table held in the copy of 7 December: each was typed in August 2025 and added
 * again in July 2026 under another spelling, by an import that compared titles only.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/cache.service', () => ({ cacheService: { getOrSet: jest.fn(async (_key: string, read: () => Promise<unknown>) => read()) } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/defillama/defillama-context.service', () => ({ DefiLlamaContextService: {} }));
const findMany = jest.fn();
const count = jest.fn(async (_args: unknown) => 0);
const findCategories = jest.fn(async () => [{ id: 1, name: 'Bridge' }, { id: 2, name: 'Community' }, { id: 3, name: 'Meme' }]);
jest.mock('../../../src/core/prisma.content.service', () => ({ prismaContent: { project: { findMany: (args: unknown) => findMany(args), count: (args: unknown) => count(args) }, category: { findMany: () => findCategories() } } }));
const findAll = jest.fn(async (_params: unknown) => ({ data: [], pagination: {} }));
const create = jest.fn(async (data: { title: string }) => ({ id: 999, ...data }));
jest.mock('../../../src/repositories', () => ({
  categoryRepository: {},
  projectRepository: { existsByTitle: async (title: string) => findMany().then((rows: Array<{ title: string }>) => rows.some((row) => row.title === title)), findIdentities: () => findMany(), findAll: (params: unknown) => findAll(params), create: (data: { title: string }) => create(data) },
}));

import { PROJECTS_READ_PAGE } from '../../../src/constants/projects';
import { PrismaProjectRepository } from '../../../src/repositories/prisma/prisma.project.repository';
import { coreName, sameProject } from '../../../src/services/project/project-identity';
import { ProjectService } from '../../../src/services/project/project.service';
import { buildCatalogue, findBySlug, queryDirectory } from '../../../src/services/projects/projects.catalogue';
import { buildProjectsOverview, type DirectoryRead, type IndexRead } from '../../../src/services/projects/projects.overview';
import { readDirectory } from '../../../src/services/projects/projects.overview.service';

const AUG14 = new Date('2025-08-14T09:00:00Z');
const JUL18 = new Date('2026-07-18T09:00:00Z');
const NOW = Date.parse('2026-12-29T20:00:00Z');

const row = (id: number, title: string, createdAt: Date, categoryId: number, extra: Record<string, string> = {}) => ({
  id, title, desc: title, logo: `${id}.jpg`, website: null, token: null, twitter: null, discord: null, telegram: null, createdAt, updatedAt: createdAt, defillamaSlug: null, categories: [{ categoryId }], ...extra,
});
const PAIRS = [
  row(4, '$BOZO', AUG14, 2, { website: 'https://linktr.ee/bozo_onhl', twitter: 'https://x.com/Bozo_HL' }),
  row(5, 'Catalyst Builders DAO', AUG14, 3, { twitter: 'https://x.com/CBD_HL' }),
  row(71, 'Sentiment', AUG14, 1, { website: 'https://www.sentiment.xyz/', twitter: 'https://x.com/sentimentxyz', defillamaSlug: 'sentiment' }),
  row(78, 'Tealstreet', AUG14, 1, { website: 'https://linktr.ee/tealstreet.io', twitter: 'https://x.com/Tealstreetio' }),
  row(82, 'Across', AUG14, 1, { website: 'https://across.to/', twitter: 'https://x.com/AcrossProtocol', token: 'ACX', defillamaSlug: 'across' }),
  row(116, 'Mon protocol', AUG14, 3, { website: 'https://hub.xyz/pixelmon', twitter: 'https://x.com/monprotocol', defillamaSlug: 'mon-protocol' }),
  row(215, 'Across Protocol', JUL18, 1, { twitter: 'https://x.com/AcrossProtocol/' }),
  row(219, 'BOZO $BOZO', JUL18, 3, { twitter: 'https://x.com/Bozo_HL' }),
  row(224, 'Catalyst Builders DAO (CBD)', JUL18, 2, { twitter: 'https://x.com/CBD_HL', discord: 'https://discord.gg/filled-from-the-second' }),
  row(292, 'Mon', JUL18, 3, { website: 'https://www.monprotocol.ai/', twitter: 'https://x.com/monprotocol', token: 'MON' }),
  row(315, 'Sentiment.xyz', JUL18, 1, { twitter: 'https://x.com/sentimentxyz' }),
  row(327, 'Tealstreet.io', JUL18, 1, { twitter: 'https://x.com/Tealstreetio' }),
];
const DUPLICATES = [215, 219, 224, 292, 315, 327];
/** Rows of the same copy that share an X account under two names. The first two are two products of one team, so the account alone merges nothing; the others wait for the owner. */
const SAME_ACCOUNT = [
  row(23, 'HypurrPump', AUG14, 1, { website: 'https://app.hypurr.fun/launches', twitter: 'https://x.com/Hypurrfun' }),
  row(24, 'HypurrFun', AUG14, 1, { website: 'https://hypurr.fun/', twitter: 'https://x.com/Hypurrfun' }),
  row(65, 'Hyperdela', AUG14, 1, { website: 'https://hyperdelta.com/', twitter: 'https://x.com/HyperdeltaX' }),
  row(257, 'Hyperdelta', JUL18, 1, { twitter: 'https://x.com/HyperdeltaX' }),
  row(92, 'Slate', AUG14, 1, { website: 'https://www.slate.ceo/', twitter: 'https://x.com/slate_ceo' }),
  row(318, 'Slate Wallet Tracker', JUL18, 1, { twitter: 'https://x.com/slate_ceo' }),
];
/** Two projects each time: another product of a team, or one name for two teams. MADE UP, to test the rule. */
const APART = [
  row(300, 'Beat', JUL18, 1, { twitter: '@beat', website: 'https://beat.example' }),
  row(301, 'Beat Pay', JUL18, 1, { twitter: '@beat', website: 'https://pay.beat.example' }),
  row(302, 'Beat (NFTs)', JUL18, 1, { twitter: '@beat' }),
  row(303, 'Orbit', JUL18, 1, { twitter: '@orbit_one' }),
  row(304, 'Orbit Labs', JUL18, 1, { twitter: '@orbit_two' }),
  row(305, 'Orbit Finance', JUL18, 1),
  row(306, 'Twin', JUL18, 1, { twitter: '@twin', defillamaSlug: 'twin-v1' }),
  row(307, 'Twin Finance', JUL18, 1, { twitter: '@twin', defillamaSlug: 'twin-v2' }),
];

const index: IndexRead = {
  readAt: NOW,
  stale: false,
  snapshot: [],
  metrics: [{ projectId: 82, slug: 'across', hlTvl: null, globalTvl: null, hlRank: null, category: null, categoryRank: null, fees24h: 1456, feesRank24h: 1 }],
};
const read = async (rows: unknown[]): Promise<DirectoryRead> => {
  findMany.mockResolvedValue(rows);
  return readDirectory();
};

describe('one row per project', () => {
  it('reads no project twice, and every count of the two pages is over the projects', async () => {
    const directory = await read([...PAIRS, ...APART]);
    for (const a of directory.rows) for (const b of directory.rows) expect(`${a.title} / ${b.title}: ${a !== b && sameProject(a, b)}`).toBe(`${a.title} / ${b.title}: false`);
    expect(directory.rows.map((entry) => entry.id)).toEqual([4, 5, 71, 78, 82, 116, 300, 301, 302, 303, 304, 305, 306, 307]);
    expect(directory.merged).toEqual([{ id: 219, title: 'BOZO $BOZO', token: null, into: 4 }, { id: 224, title: 'Catalyst Builders DAO (CBD)', token: null, into: 5 }, { id: 315, title: 'Sentiment.xyz', token: null, into: 71 }, { id: 327, title: 'Tealstreet.io', token: null, into: 78 }, { id: 215, title: 'Across Protocol', token: null, into: 82 }, { id: 292, title: 'Mon', token: 'MON', into: 116 }]);

    const overview = buildProjectsOverview({ directory, index, moves: null, history: null, publicGoodsApproved: 0, now: NOW });
    const list = queryDirectory(buildCatalogue(directory, index, null, NOW), { q: '', category: null, data: 'all', sort: 'name', page: 1, limit: 50 });
    expect([overview.glance.data?.listed, list.listed, list.total]).toEqual([14, 14, 14]);
    expect(overview.batches.data?.rows).toEqual([{ day: '2026-07-18', added: 8 }, { day: '2025-08-14', added: 6 }]);
    expect(list.earners).toEqual([{ slug: 'across', title: 'Across', hlTvl: null, fees24h: 1456 }]);
    expect(overview.byValue.data?.withFees).toBe(list.earners?.length);
  });

  it('keeps what the first row says, fills what it leaves empty, and keeps both addresses', async () => {
    const catalogue = buildCatalogue(await read(PAIRS), index, null, NOW);
    expect(catalogue.entries.map((entry) => entry.row.slug)).toEqual(['bozo', 'catalyst-builders-dao', 'sentiment', 'tealstreet', 'across', 'mon-protocol']);
    expect(findBySlug(catalogue, 'mon')).toMatchObject({ id: 116, ticker: 'MON', website: { url: 'https://hub.xyz/pixelmon' } });
    expect(findBySlug(catalogue, 'across-protocol')).toBe(findBySlug(catalogue, 'across'));
    expect(findBySlug(catalogue, 'catalyst-builders-dao-cbd')).toMatchObject({ id: 5, addedDay: '2025-08-14', categories: ['Meme'], links: { discord: 'https://discord.gg/filled-from-the-second' } });
    expect(findBySlug(catalogue, 'nobody')).toBeNull();
  });

  it('keeps the row linked to the index, even a later one, since the day of the first', async () => {
    const [across, second] = [82, 215].map((id) => PAIRS.find((entry) => entry.id === id)!);
    const directory = await read([{ ...across, defillamaSlug: null }, { ...second, defillamaSlug: 'across' }]);
    expect(directory.rows).toMatchObject([{ id: 215, defillamaSlug: 'across', website: 'https://across.to/', createdAt: AUG14.getTime() }]);
    const catalogue = buildCatalogue(directory, null, null, NOW);
    expect(findBySlug(catalogue, 'across')?.slug).toBe('across-protocol');
  });

  it('finds the two rows of a project on two pages of the table', async () => {
    const filler = Array.from({ length: PROJECTS_READ_PAGE - 1 }, (_, k) => row(1000 + k, `Filler ${k}`, JUL18, 1));
    findMany.mockReset().mockResolvedValueOnce([PAIRS.find((entry) => entry.id === 82), ...filler]).mockResolvedValueOnce([{ ...PAIRS.find((entry) => entry.id === 215), id: 5000 }]);
    const directory = await readDirectory();
    expect(directory.rows).toHaveLength(PROJECTS_READ_PAGE);
    expect(directory.merged).toEqual([{ id: 5000, title: 'Across Protocol', token: null, into: 82 }]);
  });

  it('does not merge two names on a shared X account', async () => {
    const directory = await read(SAME_ACCOUNT);
    expect([directory.rows.length, directory.merged]).toEqual([SAME_ACCOUNT.length, []]);
  });

  it('gives the old list the count of the Directory: the same rows left out, in the page and in its total', async () => {
    findMany.mockResolvedValue([...PAIRS, ...SAME_ACCOUNT]);
    const service = new ProjectService();
    await service.getList({ page: '2', limit: '5' } as never);
    const asked = findAll.mock.calls[0][0] as { excludeIds: number[] };
    expect(asked).toMatchObject({ page: 2, limit: 5 });
    expect([...asked.excludeIds].sort((a, b) => a - b)).toEqual(DUPLICATES);
    expect((await readDirectory()).merged?.map((entry) => entry.id).sort((a, b) => a - b)).toEqual(DUPLICATES);

    findMany.mockReset().mockResolvedValue([]);
    await new PrismaProjectRepository().findAll({ page: 1, limit: 5, excludeIds: asked.excludeIds });
    expect(count).toHaveBeenLastCalledWith({ where: { id: { notIn: asked.excludeIds } } });
    expect(findMany.mock.calls[0][0]).toMatchObject({ where: { id: { notIn: asked.excludeIds } } });
    await new PrismaProjectRepository().findAll({ page: 1, limit: 5 });
    expect(count).toHaveBeenLastCalledWith({ where: {} });
  });

  it('cleans a name of its ticker, its initials and its last word, and of nothing else', () => {
    expect(['$BOZO', 'BOZO $BOZO', 'Catalyst Builders DAO (CBD)', 'Across Protocol', 'Beat (NFTs)', 'Beat Pay'].map(coreName)).toEqual(['bozo', 'bozo', 'catalystbuilders', 'across', 'beatnfts', 'beatpay']);
    // Names without a Latin letter stay apart.
    expect(sameProject({ title: '\u6c34', twitter: '@one' }, { title: '\u706b', twitter: '@one' })).toBe(false);
  });

  it('refuses to create a project the table has under another spelling, and creates another product of its team', async () => {
    findMany.mockResolvedValue([...PAIRS, ...APART]);
    const service = new ProjectService();
    Object.assign(service, { invalidateEntityListCache: async () => undefined });
    await expect(service.createWithUpload({ title: 'Across Protocol V4', desc: 'd', twitter: 'https://x.com/AcrossProtocol' })).resolves.toMatchObject({ id: 999 });
    create.mockClear();
    await expect(service.createWithUpload({ title: 'ACROSS Labs', desc: 'd', twitter: 'x.com/acrossprotocol' })).rejects.toMatchObject({ code: 'PROJECT_ALREADY_EXISTS' });
    expect(create).not.toHaveBeenCalled();
  });
});
