/**
 * The copy of the third-party index every project page shares: what each of its readers gets, the time the index was
 * read (not the time the copy was served), and the change over 7 days, ours. The index's answers are MADE UP.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
const loadHistory = jest.fn();
jest.mock('../../../src/services/projects/projects.history.service', () => ({ loadHistory: () => loadHistory() }));

/** What the cache holds, as JSON: a hit, a miss, or the last copy when the read fails. */
const store = new Map<string, string>();
const expired = new Map<string, string>();
const getOrSetWithMeta = async (key: string, fetchFn: () => Promise<unknown>) => {
  const held = store.get(key);
  if (held) return { data: JSON.parse(held), stale: false };
  try {
    const data = await fetchFn();
    store.set(key, JSON.stringify(data));
    return { data, stale: false };
  } catch (error) {
    const last = expired.get(key);
    if (!last) throw error;
    return { data: JSON.parse(last), stale: true };
  }
};
jest.mock('../../../src/core/cache.service', () => ({
  cacheService: { getOrSet: async (key: string, fetchFn: () => Promise<unknown>) => (await getOrSetWithMeta(key, fetchFn)).data, getOrSetWithMeta: (key: string, fetchFn: () => Promise<unknown>) => getOrSetWithMeta(key, fetchFn) },
}));
const expire = () => {
  for (const [key, value] of store) expired.set(key, value);
  store.clear();
};

const HL = 'Hyperliquid L1';
const client = {
  getProtocols: jest.fn(async () => [
    { name: 'Lender One', slug: 'lender-one', category: 'Lending', chains: [HL], tvl: 300, change_7d: -40, logo: 'l.png', parentProtocolSlug: 'lender', chainTvls: { [HL]: 200, [`${HL}-borrowed`]: 90 } },
    { name: 'Lender Two', slug: 'lender-two', category: 'Lending', chains: [HL], tvl: 100, change_7d: 10, parentProtocol: 'parent#lender', chainTvls: { [HL]: 100 } },
    { name: 'Pool', slug: 'pool', category: 'Lending', chains: [HL, 'Base'], tvl: 900, change_7d: 3, chainTvls: { [HL]: 50, Base: 850 } },
    { name: 'Elsewhere', slug: 'elsewhere', category: 'Dexs', chains: ['Base'], tvl: 9, chainTvls: { Base: 9 } },
  ]),
  getChainFeesOverview: jest.fn(async () => ({ total24h: 70, protocols: [{ name: 'Lender One', slug: 'lender-one', parentProtocol: 'parent#lender', total24h: 40 }, { name: 'Pool', slug: 'pool', total24h: 30 }] })),
  getChainDexsOverview: jest.fn(async () => ({ total24h: 5, protocols: [{ name: 'Pool', slug: 'pool', total24h: 5 }] })),
  getChains: jest.fn(async () => [{ name: HL, tvl: 1000 }]),
};
jest.mock('../../../src/clients/defillama/defillama.client', () => ({ DefiLlamaClient: { getInstance: () => client } }));
jest.mock('../../../src/core/prisma.content.service', () => ({
  prismaContent: {
    project: {
      findMany: async () => [
        { id: 1, title: 'Lender', logo: 'a', defillamaSlug: 'lender-one', categories: [{ categoryId: 1 }] },
        { id: 2, title: 'Pool', logo: 'b', defillamaSlug: 'pool', categories: [{ categoryId: 1 }] },
        { id: 3, title: 'Gone', logo: 'c', defillamaSlug: 'gone', categories: [{ categoryId: 2 }] },
      ],
    },
  },
}));

import { DefiLlamaContextService } from '../../../src/services/defillama/defillama-context.service';

const T0 = Date.parse('2026-12-29T20:00:00Z');
const MINUTE = 60_000;
const service = DefiLlamaContextService.getInstance();
/** The series of the lender lost 4 % in 7 days; the index says -23 % of it. Nothing is stored of the pool. */
const STORED = { readAt: T0, to: '2026-12-28', spans: [], weekDays: ['2026-12-21', '2026-12-28'], usd: { lender: [312_500, 300_000] }, hype: [60, 61] };

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(T0);
  store.clear();
  expired.clear();
  jest.clearAllMocks();
  loadHistory.mockResolvedValue(STORED);
});
afterEach(() => jest.useRealTimers());

describe('the shared copy of the index', () => {
  it('gives each reader the same figures as before the time was stored with them', async () => {
    const lender = { slug: 'lender', name: 'Lender', category: 'Lending', hlTvl: 300, hlBorrowed: 90, globalTvl: 400, monoChain: true, logo: 'l.png', memberSlugs: ['lender-one', 'lender-two'] };
    const pool = { slug: 'pool', name: 'Pool', category: 'Lending', hlTvl: 50, hlBorrowed: null, globalTvl: 900, monoChain: false, logo: null, memberSlugs: ['pool'] };
    // The daily loop of the histories.
    expect(await service.getHlSnapshot()).toEqual([lender, pool]);
    // `GET /defillama/projects-map`.
    expect(await service.getProjectsListMetrics()).toEqual([
      { projectId: 1, slug: 'lender-one', hlTvl: 300, globalTvl: 400, hlRank: 1, category: 'Lending', categoryRank: 1, fees24h: 40, feesRank24h: 1, change7d: expect.closeTo(-4, 9) },
      { projectId: 2, slug: 'pool', hlTvl: 50, globalTvl: 900, hlRank: 2, category: 'Lending', categoryRank: 2, fees24h: 30, feesRank24h: 2, change7d: null },
      { projectId: 3, slug: 'gone', hlTvl: null, globalTvl: null, hlRank: null, category: null, categoryRank: null, fees24h: null, feesRank24h: null, change7d: null },
    ]);
    // `GET /defillama/chain-stats`.
    expect(await service.getChainStats()).toEqual({ tvl: 1000, fees24h: 70, volumeDex24h: 5, protocolsTracked: 2 });
    // `GET /project/:id/context`, of a linked row and of one that is not.
    const linked = await service.getProjectContext({ id: 1, defillamaSlug: 'lender-one', categoryIds: [1] });
    expect(linked.position).toMatchObject({ slug: 'lender', hlTvl: 300, hlBorrowed: 90, shareOfChainPct: 30, categoryRank: 1, categorySize: 2, categoryTvl: 350, change7d: expect.closeTo(-4, 9), fees24h: 40, feesRank24h: 1, volume24h: null, volumeRankCount: 1 });
    expect(linked.peers.map(({ slug, projectId, isCurrent, change7d }) => [slug, projectId, isCurrent, change7d])).toEqual([['lender', 1, true, expect.closeTo(-4, 9)], ['pool', 2, false, null]]);
    const unlinked = await service.getProjectContext({ id: 9, defillamaSlug: null, categoryIds: [1] });
    expect([unlinked.position, unlinked.peersScope, unlinked.peers.map((peer) => peer.projectId)]).toEqual([null, 'db-category', [1, 2]]);
    // One read of each list, however many readers.
    expect([client.getProtocols.mock.calls.length, client.getChainFeesOverview.mock.calls.length]).toEqual([1, 1]);
  });

  it('says when the index was read, not when the copy was served', async () => {
    expect(await service.getProjectsIndex()).toMatchObject({ readAt: T0, stale: false });
    jest.setSystemTime(T0 + 9 * MINUTE);
    const later = await service.getProjectsIndex();
    expect(later).toMatchObject({ readAt: T0, stale: false });
    expect(later.snapshot).toHaveLength(2);
    expect(client.getProtocols).toHaveBeenCalledTimes(1);
  });

  it('gives the older of its two reads, and that of the TVL alone when the fees were not read', async () => {
    await service.getHlSnapshot();
    jest.setSystemTime(T0 + 4 * MINUTE);
    expect((await service.getProjectsIndex()).readAt).toBe(T0);
    store.clear();
    client.getChainFeesOverview.mockRejectedValueOnce(new Error('down'));
    const noFees = await service.getProjectsIndex();
    expect(noFees).toMatchObject({ readAt: T0 + 4 * MINUTE, stale: false });
    expect(noFees.metrics[0]).toMatchObject({ hlTvl: 300, fees24h: null });
  });

  it('keeps the first time and says stale when a refresh fails', async () => {
    await service.getProjectsIndex();
    expire();
    jest.setSystemTime(T0 + 15 * MINUTE);
    client.getProtocols.mockRejectedValueOnce(new Error('down'));
    expect(await service.getProjectsIndex()).toMatchObject({ readAt: T0, stale: true });
  });

  it('shows no change rather than the one of the index when the stored days cannot be read', async () => {
    loadHistory.mockRejectedValue(new Error('down'));
    expect((await service.getProjectsListMetrics()).map((metric) => metric.change7d)).toEqual([null, null, null]);
    expect((await service.getProjectContext({ id: 1, defillamaSlug: 'lender-one', categoryIds: [1] })).position?.change7d).toBeNull();
    // One try for both, and the next one 30 seconds later.
    expect(loadHistory).toHaveBeenCalledTimes(1);
    loadHistory.mockResolvedValue(STORED);
    jest.setSystemTime(Date.now() + 31_000);
    expect((await service.getProjectsListMetrics())[0].change7d).toBeCloseTo(-4, 9);
  });
});
