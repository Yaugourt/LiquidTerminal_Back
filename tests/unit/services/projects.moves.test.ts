/** "Did deposits move, or only HYPE's price?": the window, the block and the daily loop. Every figure here is SYNTHETIC. */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/prisma.content.service', () => ({ prismaContent: {} }));
jest.mock('../../../src/core/cache.service', () => ({ cacheService: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/clients/hyperliquid/hype/hype.client', () => ({ HyperliquidHypeClient: {} }));
jest.mock('../../../src/services/defillama/defillama-context.service', () => ({ DefiLlamaContextService: {} }));

import { projectsOverviewSchema, PROJECTS_REASON } from '../../../src/contracts/projects/overview';
import { hypeEnds, movesWindow, seriesEnds, type MovesCopy } from '../../../src/services/projects/projects.moves';
import { movesProjects, ProjectsMovesService, type ProjectsMovesDeps } from '../../../src/services/projects/projects.moves.service';
import { buildProjectsOverview, type DirectoryRow } from '../../../src/services/projects/projects.overview';
import type { HlSnapshotEntry, SeriesPoint } from '../../../src/types/defillama-context.types';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 28, 1, 20);
const WINDOW = { from: '2026-11-27', to: '2026-12-27' };

const row = (id: number, title: string, defillamaSlug: string | null): DirectoryRow => ({ id, title, logo: null, website: null, createdAt: 0, updatedAt: 0, defillamaSlug, categoryIds: [] });
const ROWS = [row(1, 'Child of Beta', 'beta-child'), row(2, 'Alpha', 'alpha'), row(3, 'Beta', 'beta'), row(4, 'Gone', 'gone'), row(5, 'Plain', null), row(6, 'Tiny', 'tiny'), row(7, 'Short', 'short')];
const entry = (slug: string, hlTvl: number, memberSlugs = [slug]): HlSnapshotEntry => ({ slug, name: slug, category: null, hlTvl, hlBorrowed: null, globalTvl: hlTvl, change7d: null, monoChain: true, logo: null, memberSlugs });
const SNAPSHOT = [entry('alpha', 9e6), entry('beta', 2e6, ['beta-child', 'beta-two']), entry('tiny', 4e6), entry('short', 3e6), entry('unlinked', 5e6)];

const COPY: MovesCopy = {
  readAt: NOW,
  ...WINDOW,
  hype: { from: 50, to: 55 },
  projects: { alpha: 2, beta: 3, tiny: 6, short: 7, late: 5, removed: 99 },
  read: { alpha: { from: 10e6, to: 12e6 }, beta: { from: 400_000, to: 20_000 }, tiny: { from: 99_999, to: 4e6 }, short: null, removed: { from: 1e6, to: 1e6 } },
  failed: ['late', 'removed'],
};
const overview = (moves: MovesCopy | null, now = NOW) => buildProjectsOverview({ directory: { readAt: now, rows: ROWS, categories: [] }, index: null, moves, publicGoodsApproved: 0, now });

describe('the window', () => {
  it('ends at 00:00 UTC of the day before and starts 30 days earlier', () => {
    expect(movesWindow(NOW)).toEqual(WINDOW);
    expect(movesWindow(Date.UTC(2026, 11, 28))).toEqual(WINDOW);
    expect(movesWindow(Date.UTC(2026, 11, 28) - 1)).toEqual({ from: '2026-11-26', to: '2026-12-26' });
  });

  it("takes HYPE at 00:00 UTC as the close of the day before, and no neighbour for a missing day", () => {
    expect(hypeEnds([['2026-11-26', 50], ['2026-11-27', 51], ['2026-12-26', 55], ['2026-12-27', 56]], WINDOW)).toEqual({ from: 50, to: 55 });
    expect(hypeEnds([['2026-11-27', 51], ['2026-12-26', 55]], WINDOW)).toBeNull();
  });

  it('takes the point of each day, a zero included, never the running point nor a neighbour', () => {
    const at = (day: string, hours = 0): number => Date.parse(day) + hours * 3_600_000;
    const points: SeriesPoint[] = [{ t: at('2026-11-26'), v: 1 }, { t: at('2026-11-27'), v: 2 }, { t: at('2026-12-27'), v: 0 }, { t: at('2026-12-27', 5), v: 9 }, { t: at('2026-12-28', 1), v: 10 }];
    expect(seriesEnds(points, WINDOW)).toEqual({ from: 2, to: 0 });
    expect(seriesEnds(points.slice(0, 1).concat(points.slice(2)), WINDOW)).toBeNull();
    expect(seriesEnds(null, WINDOW)).toBeNull();
  });
});

describe('the block', () => {
  it("gives each project's change beside HYPE's, the largest rise first, and counts what it does not draw", () => {
    const { moves, ...rest } = overview(COPY);
    expect(projectsOverviewSchema.safeParse({ moves, ...rest }).success).toBe(true);
    expect(moves).toMatchObject({ status: 'partial', readAt: NOW, source: ['hyperliquid'], reasons: [PROJECTS_REASON.MOVES_PARTIAL] });
    expect(moves.data).toMatchObject({ origin: 'third-party-index', from: Date.UTC(2026, 10, 27), to: Date.UTC(2026, 11, 27), days: 30, underFloor: 1, withoutPoint: 1, notRead: 1, floorUsd: 100_000 });
    expect(moves.data!.hype.change).toBeCloseTo(0.1, 12);
    expect(moves.data!.rows.map(({ title, change }) => [title, Math.round(change * 1e6) / 1e6])).toEqual([['Alpha', 0.2], ['Beta', -0.95]]);
  });

  it('is unavailable before the first reading, and stale three days after the end of its window', () => {
    expect(overview(null).moves).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [PROJECTS_REASON.MOVES_NO_COPY], data: null });
    expect(overview({ ...COPY, failed: [] }, Date.UTC(2026, 11, 30)).moves.status).toBe('ok');
    expect(overview({ ...COPY, failed: [] }, Date.UTC(2026, 11, 30) + 1).moves).toMatchObject({ status: 'stale', reasons: [PROJECTS_REASON.MOVES_STALE] });
  });
});

describe('the series read', () => {
  it('are those of the linked rows with value on Hyperliquid, each once, under the row that names it', () => {
    expect(movesProjects(ROWS, SNAPSHOT)).toEqual({ alpha: 2, beta: 3, tiny: 6, short: 7 });
    expect(movesProjects(ROWS.filter(({ id }) => id !== 3), SNAPSHOT)).toMatchObject({ beta: 1 });
  });
});

describe('the daily loop', () => {
  const make = (over: Partial<ProjectsMovesDeps> = {}) => {
    const clock = { now: NOW };
    const store: { copy: MovesCopy | null } = { copy: null };
    const series = (from: number, to: number): SeriesPoint[] => [{ t: Date.parse(WINDOW.from), v: from }, { t: Date.parse(WINDOW.to), v: to }];
    const deps = {
      load: async () => store.copy,
      save: async (copy: MovesCopy) => void (store.copy = copy),
      projects: jest.fn(async () => ({ beta: 3, alpha: 2 })),
      history: jest.fn(async (slug: string): Promise<SeriesPoint[] | null> => (slug === 'alpha' ? series(10, 12) : series(4, 2))),
      heldCloses: jest.fn(async (): Promise<[string, number][]> => [['2026-11-26', 50], ['2026-12-26', 55]]),
      readCloses: jest.fn(async (): Promise<[string, number][]> => [['2026-11-26', 40], ['2026-12-26', 44]]),
      lock: (async (_key: string, _ttl: number, fn: () => Promise<unknown>) => fn()) as unknown as ProjectsMovesDeps['lock'],
      enabled: () => true,
      wait: jest.fn(async () => undefined),
      now: () => clock.now,
      ...over,
    };
    return { service: new ProjectsMovesService(deps), deps, store, clock };
  };

  it('reads each series once a day, spaced, and HYPE from the closes already held', async () => {
    const { service, deps, store, clock } = make();
    expect(await service.step()).toEqual({ readAt: NOW, ...WINDOW, hype: { from: 50, to: 55 }, projects: { beta: 3, alpha: 2 }, read: { alpha: { from: 10, to: 12 }, beta: { from: 4, to: 2 } }, failed: [] });
    expect(deps.history.mock.calls).toEqual([['alpha'], ['beta']]);
    expect(deps.wait).toHaveBeenCalledTimes(1);
    expect(deps.readCloses).not.toHaveBeenCalled();
    clock.now += 22 * 3_600_000;
    expect(await service.step()).toBeNull();
    expect(deps.history).toHaveBeenCalledTimes(2);
    expect(store.copy?.to).toBe(WINDOW.to);
  });

  it('asks again only for the series that failed, and keeps the ends it has', async () => {
    let down = true;
    const history = jest.fn(async (slug: string): Promise<SeriesPoint[] | null> => {
      if (slug === 'beta' && down) throw new Error('502');
      return null;
    });
    const { service, deps, store } = make({ history });
    await service.step();
    expect(store.copy).toMatchObject({ read: { alpha: null }, failed: ['beta'] });
    down = false;
    await service.step();
    expect(history.mock.calls).toEqual([['alpha'], ['beta'], ['beta']]);
    expect(deps.projects).toHaveBeenCalledTimes(1);
    expect(store.copy).toMatchObject({ read: { alpha: null, beta: null }, failed: [] });
  });

  it('leaves the copy of the day before when nothing answers, and does nothing in the first hour or when off', async () => {
    const { service, store, clock } = make({ history: jest.fn().mockRejectedValue(new Error('down')) });
    store.copy = { ...COPY, to: '2026-12-26' };
    expect(await service.step()).toBeNull();
    expect(store.copy.to).toBe('2026-12-26');
    clock.now = Date.UTC(2026, 11, 28, 0, 59);
    const early = make();
    early.clock.now = clock.now;
    expect(await early.service.step()).toBeNull();
    expect(early.deps.projects).not.toHaveBeenCalled();
    expect(await make({ enabled: () => false }).service.step()).toBeNull();
  });

  it('reads the days it needs from Hyperliquid when the held closes do not have them, and gives up without a price', async () => {
    const { service, deps, store } = make({ heldCloses: async () => { throw new Error('no copy'); } });
    await service.step();
    expect(deps.readCloses).toHaveBeenCalledWith(Date.parse('2026-11-26'), Date.parse('2026-12-27') - 1);
    expect(store.copy?.hype).toEqual({ from: 40, to: 44 });
    const none = make({ heldCloses: async () => [], readCloses: async () => [] });
    expect(await none.service.step()).toBeNull();
    expect(none.deps.history).not.toHaveBeenCalled();
    expect(NOW - Date.parse(WINDOW.to)).toBeGreaterThan(DAY);
  });
});
