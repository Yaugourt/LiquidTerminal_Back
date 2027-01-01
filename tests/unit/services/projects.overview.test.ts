jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/prisma.content.service', () => ({ prismaContent: {} }));
jest.mock('../../../src/core/cache.service', () => ({ cacheService: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/defillama/defillama-context.service', () => ({ DefiLlamaContextService: { getInstance: () => ({}) } }));

import { projectsOverviewSchema, PROJECTS_REASON } from '../../../src/contracts/projects/overview';
import { buildProjectsOverview, categoryGroups, creationDays, hasProjectsData, type DirectoryRead, type IndexRead } from '../../../src/services/projects/projects.overview';
import { ProjectsOverviewService } from '../../../src/services/projects/projects.overview.service';
import type { HistoryCopy } from '../../../src/services/projects/projects.history';
import type { HlSnapshotEntry, ProjectListMetric } from '../../../src/types/defillama-context.types';

const DAY = 24 * 3600 * 1000;
const NOW = Date.UTC(2026, 11, 7, 12, 28);
const NOV1 = Date.UTC(2026, 10, 1, 19, 45);
const JUL18 = Date.UTC(2026, 6, 18, 10, 0);

const row = (id: number, title: string, extra: Partial<DirectoryRead['rows'][number]> = {}) => ({
  id,
  title,
  logo: null,
  website: `${title.toLowerCase()}.xyz`,
  createdAt: JUL18,
  updatedAt: JUL18,
  defillamaSlug: null,
  categoryIds: [1],
  ...extra,
});

const directory: DirectoryRead = {
  readAt: NOW - 1000,
  categories: [
    { id: 1, name: 'DEFI' },
    { id: 2, name: 'Socialfi' },
    { id: 3, name: 'sociafi' },
    { id: 4, name: 'Tools' },
    { id: 5, name: 'Empty' },
  ],
  rows: [
    row(1, 'Alpha', { defillamaSlug: 'alpha', createdAt: NOV1, updatedAt: NOV1 }),
    row(2, 'Beta', { defillamaSlug: 'beta-child' }),
    row(3, 'Gamma', { defillamaSlug: 'gamma' }),
    row(4, 'Delta', { defillamaSlug: 'delta', categoryIds: [2, 3] }),
    row(5, 'Epsilon', { categoryIds: [3, 4], website: null, createdAt: NOV1, updatedAt: NOW - DAY }),
    row(6, 'Zeta', { categoryIds: [] }),
  ],
};

const entry = (slug: string, hlTvl: number, members: string[], monoChain = true, change7d: number | null = -8.5): HlSnapshotEntry => ({
  slug,
  name: slug,
  category: 'Lending',
  hlTvl,
  hlBorrowed: null,
  globalTvl: hlTvl,
  change7d,
  monoChain,
  logo: null,
  memberSlugs: members,
});

const metric = (projectId: number, slug: string, hlTvl: number | null, fees24h: number | null, change7d: number | null): ProjectListMetric => ({
  projectId,
  slug,
  hlTvl,
  globalTvl: hlTvl,
  hlRank: null,
  category: null,
  categoryRank: null,
  fees24h,
  feesRank24h: null,
  change7d,
});

const index: IndexRead = {
  readAt: NOW - 2000,
  stale: false,
  snapshot: [entry('alpha', 600e6, ['alpha']), entry('beta-parent', 150e6, ['beta-child', 'beta-two', 'beta-three'], false, null), entry('gamma', 500, ['gamma'])],
  metrics: [metric(1, 'alpha', 600e6, 35000, -8.5), metric(2, 'beta-child', 150e6, null, null), metric(3, 'gamma', 500, 3, null), metric(4, 'delta', null, null, null)],
};

/** The stored days of two of the series, ending the day before the read: made up, to test the rule. */
const history: HistoryCopy = { readAt: NOW - 3000, to: '2026-12-06', spans: [], weekDays: ['2026-11-29', '2026-12-06'], usd: { alpha: [500e6, 550e6], 'beta-parent': [200e6, 150e6], gamma: [400, 500] }, hype: [60, 61] };

describe('projects overview', () => {
  const overview = buildProjectsOverview({ directory, index, moves: null, history, publicGoodsApproved: 0, now: NOW });

  it('fits its contract', () => {
    expect(projectsOverviewSchema.safeParse(overview).success).toBe(true);
    expect(hasProjectsData(overview)).toBe(true);
  });

  it('counts rows, merges category variants and never counts a row twice in one group', () => {
    const groups = categoryGroups(directory);
    expect(groups).toEqual([
      { label: 'DeFi', ids: [1], projects: 3 },
      { label: 'SocialFi', ids: [2, 3], projects: 2 },
      { label: 'Tools', ids: [4], projects: 1 },
    ]);
    expect(overview.byCategory.data?.uncategorized).toBe(1);
    const glance = overview.glance.data!;
    expect(glance.listed).toBe(6);
    expect(glance.categories).toBe(3);
    expect(glance.linkedToIndex).toBe(4);
    expect(glance.sitesListed).toBe(5);
    expect(glance.sitesChecked).toBeNull();
    expect(glance.addedLast30d).toBe(0);
    expect(glance.lastBatch).toEqual({ day: '2026-11-01', added: 2 });
    expect(glance.lastWriteAt).toBe(NOW - DAY);
    expect(glance.publicGoodsApproved).toBe(0);
  });

  it('lists creation days newest first', () => {
    expect(creationDays(directory.rows)).toEqual([
      { day: '2026-11-01', added: 2 },
      { day: '2026-07-18', added: 4 },
    ]);
    expect(overview.batches.data).toEqual({ rows: [{ day: '2026-11-01', added: 2 }, { day: '2026-07-18', added: 4 }], largest: [{ day: '2026-07-18', added: 4 }, { day: '2026-11-01', added: 2 }], days: 2 });
  });

  it('finds the three largest creation days among all of them, past the eight it lists', () => {
    // The real sizes of the eight days of December, oldest first, then a ninth day.
    const sizes = [132, 3, 1, 119, 71, 1, 135, 0, 2].map((added, n) => ({ at: Date.UTC(2025, 7, 14) + n * 30 * DAY, added: Math.max(1, added) }));
    const rows = sizes.flatMap(({ at, added }, n) => Array.from({ length: added }, (_, k) => row(n * 1000 + k + 1, `Row ${n}-${k}`, { createdAt: at, updatedAt: at })));
    const batches = buildProjectsOverview({ directory: { ...directory, rows }, index: null, moves: null, history: null, publicGoodsApproved: 0, now: NOW }).batches.data!;
    expect(batches.days).toBe(9);
    expect(batches.rows).toHaveLength(8);
    expect(batches.rows.some(({ day }) => day === '2025-08-14')).toBe(false);
    expect(batches.largest.map(({ added }) => added)).toEqual([135, 132, 119]);
    expect(batches.largest[1].day).toBe('2025-08-14');
  });

  it('lists the linked rows by TVL on Hyperliquid, says the products a parent adds up, hides the small ones', () => {
    const byValue = overview.byValue.data!;
    expect(overview.byValue.source).toEqual([]);
    expect(byValue.origin).toBe('third-party-index');
    expect(byValue.rows.map((entryRow) => entryRow.title)).toEqual(['Alpha', 'Beta']);
    expect(byValue.rows[0]).toMatchObject({ products: 1, change7dGap: null, fees24h: 35000, categories: ['DeFi'] });
    expect(byValue.rows[1]).toMatchObject({ products: 3, change7dGap: null, fees24h: null });
    expect(byValue).toMatchObject({ linked: 4, withTvl: 2, underFloor: 1, withFees: 2, floorUsd: 1000 });
  });

  it('takes the change over 7 days from the stored days, never from the index, and says why there is none', () => {
    // The index says -8.5 % for Alpha and nothing for Beta, which is on several chains: the days we store say +10 % and -25 %.
    const changesOf = (stored: HistoryCopy | 'not_read' | null, now = NOW) => {
      const data = buildProjectsOverview({ directory, index, moves: null, history: stored, publicGoodsApproved: 0, now }).byValue.data!;
      return [data.change7dTo, ...data.rows.map((entryRow) => entryRow.change7d ?? entryRow.change7dGap)];
    };
    expect(changesOf(history)).toEqual(['2026-12-06', expect.closeTo(0.1, 12), -0.25]);
    expect(changesOf(null)).toEqual([null, 'not_stored', 'not_stored']);
    expect(changesOf('not_read')).toEqual([null, 'not_read', 'not_read']);
    expect(changesOf({ ...history, usd: { alpha: [null, 550e6], 'beta-parent': [900, 150e6] } })).toEqual(['2026-12-06', 'not_stored', 'small_before']);
    // Three days after the last stored one, "7 days" would be a week of the past.
    expect(changesOf(history, NOW + 3 * DAY)).toEqual([null, 'not_stored', 'not_stored']);
  });

  it('counts a project with fees whatever its TVL, and one at zero fees not at all', () => {
    const fees = (fees24h: number | null) => buildProjectsOverview({ directory, index: { ...index, metrics: [...index.metrics.slice(0, 3), metric(4, 'delta', null, fees24h, null)] }, moves: null, history, publicGoodsApproved: 0, now: NOW }).byValue.data!.withFees;
    expect([fees(null), fees(0), fees(1456)]).toEqual([2, 2, 3]);
  });

  it('tells a read that failed, a table still empty and a reading switched off apart', async () => {
    const moves = { readAt: NOW, from: '2026-11-06', to: '2026-12-06', hype: { from: 60, to: 61 }, projects: {}, read: {}, failed: [] };
    const reasonsOf = (input: Partial<Parameters<typeof buildProjectsOverview>[0]>) => {
      const built = buildProjectsOverview({ directory, index, moves, history: null, publicGoodsApproved: 0, now: NOW, ...input });
      return [built.moves.reasons, built.history.reasons].map(([reason]) => reason ?? null);
    };
    expect(reasonsOf({})).toEqual([null, PROJECTS_REASON.HISTORY_NO_DAYS]);
    expect(reasonsOf({ history: 'not_read' })).toEqual([null, PROJECTS_REASON.HISTORY_NOT_READ]);
    expect(reasonsOf({ moves: null })).toEqual([PROJECTS_REASON.MOVES_NO_COPY, PROJECTS_REASON.MOVES_NO_COPY]);
    expect(reasonsOf({ off: { moves: false, days: true } })).toEqual([null, PROJECTS_REASON.HISTORY_OFF]);
    expect(reasonsOf({ moves: null, off: { moves: true, days: true } })).toEqual([PROJECTS_REASON.MOVES_OFF, PROJECTS_REASON.MOVES_OFF]);
    const failing = new ProjectsOverviewService({ readDirectory: async () => directory, readIndex: async () => index, loadMoves: async () => moves, loadHistory: async () => { throw new Error('db down'); }, countApprovedPublicGoods: async () => 0, now: () => NOW }, false);
    expect((await failing.build()).history).toMatchObject({ status: 'unavailable', reasons: [PROJECTS_REASON.HISTORY_NOT_READ] });
  });

  it('a missing index leaves the directory blocks whole', () => {
    const without = buildProjectsOverview({ directory, index: null, moves: null, history: null, publicGoodsApproved: null, now: NOW });
    expect(without.byValue).toMatchObject({ status: 'unavailable', data: null, reasons: [PROJECTS_REASON.INDEX_UNAVAILABLE] });
    expect(without.glance.status).toBe('partial');
    expect(without.glance.reasons).toEqual([PROJECTS_REASON.PUBLIC_GOODS_UNAVAILABLE]);
    expect(without.byCategory.status).toBe('ok');
    expect(projectsOverviewSchema.safeParse(without).success).toBe(true);
  });

  it('a missing directory gives no data and the route a 503', async () => {
    const none = buildProjectsOverview({ directory: null, index, moves: null, history: null, publicGoodsApproved: 0, now: NOW });
    expect(hasProjectsData(none)).toBe(false);
    const service = new ProjectsOverviewService(
      {
        readDirectory: async () => {
          throw new Error('db down');
        },
        readIndex: async () => index, loadMoves: async () => null, loadHistory: async () => null,
        countApprovedPublicGoods: async () => 0,
        now: () => NOW,
      },
      false
    );
    await expect(service.get()).resolves.toBeNull();
  });

  it('serializes once per build and keeps the ETag while nothing changes', async () => {
    const service = new ProjectsOverviewService({ readDirectory: async () => directory, readIndex: async () => index, loadMoves: async () => null, loadHistory: async () => null, countApprovedPublicGoods: async () => 0, now: () => NOW }, false);
    const first = await service.get();
    const second = await service.get();
    expect(first?.etag).toMatch(/^W\/"projects-overview-[0-9a-f]{16}"$/);
    expect(second).toBe(first);
    expect(JSON.parse(first!.json).success).toBe(true);
  });
});
