/**
 * "Did deposits move, or only HYPE's price?": the window, the block and the daily loop, on the real histories read on
 * 29 December (`tests/fixtures/projects`). A case the recording does not hold is made by taking something out of it.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/prisma.content.service', () => ({ prismaContent: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {} }));
jest.mock('../../../src/core/cache.service', () => ({ cacheService: {} }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/clients/hyperliquid/hype/hype.client', () => ({ HyperliquidHypeClient: {} }));
jest.mock('../../../src/services/defillama/defillama-context.service', () => ({ DefiLlamaContextService: {} }));

import { projectsOverviewSchema, PROJECTS_REASON } from '../../../src/contracts/projects/overview';
import { hypeEnds, movesWindow, seriesEnds, type MovesCopy } from '../../../src/services/projects/projects.moves';
import { movesProjects, ProjectsMovesService, type HeldCloses, type ProjectsMovesDeps } from '../../../src/services/projects/projects.moves.service';
import { buildProjectsOverview } from '../../../src/services/projects/projects.overview';
import type { SeriesPoint } from '../../../src/types/defillama-context.types';
import { HYPE_CLOSES, INDEX, movesCopy, READ_AT, ROWS, SERIES, valueOn, WINDOW } from '../../fixtures/projects/moves';

const DAY = 86_400_000;
const PROJECTS = movesProjects(ROWS, INDEX);
const COPY = movesCopy(PROJECTS);
const without = <T>(record: Record<string, T>, slug: string): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([key]) => key !== slug));
const overview = (moves: MovesCopy | null, now = READ_AT) => buildProjectsOverview({ directory: { readAt: now, rows: ROWS, categories: [] }, index: null, moves, history: null, publicGoodsApproved: 0, now });

describe('the window', () => {
  it('ends at 00:00 UTC of the day before and starts 30 days earlier', () => {
    expect(movesWindow(READ_AT)).toEqual(WINDOW);
    expect(movesWindow(Date.UTC(2026, 11, 29))).toEqual(WINDOW);
    expect(movesWindow(Date.UTC(2026, 11, 29) - 1)).toEqual({ from: '2026-11-27', to: '2026-12-27' });
  });

  it("takes HYPE at 00:00 UTC as the close of the day before, and no neighbour for a missing day", () => {
    expect(hypeEnds(HYPE_CLOSES, WINDOW)).toEqual({ from: 63.535, to: 69.223 });
    expect(hypeEnds(HYPE_CLOSES.filter(([day]) => day !== '2026-11-27'), WINDOW)).toBeNull();
  });

  it('takes the point of each day, a zero included, never the running point nor a neighbour', () => {
    for (const [slug, points] of Object.entries(SERIES)) {
      expect(seriesEnds(points, WINDOW)).toEqual({ from: valueOn(slug, WINDOW.from), to: valueOn(slug, WINDOW.to) });
      // The last point of every series is the running one of the 29th.
      expect(points[points.length - 1].t).toBeGreaterThan(Date.parse('2026-12-29'));
    }
    // PrimeFi held nothing on Hyperliquid on 28 November: a true zero.
    expect(seriesEnds(SERIES.primefi, WINDOW)?.from).toBe(0);
    expect(seriesEnds(SERIES.kinetiq.filter((point) => point.t !== Date.parse(WINDOW.from)), WINDOW)).toBeNull();
    expect(seriesEnds(null, WINDOW)).toBeNull();
  });
});

describe('the block', () => {
  it("gives each project's change beside HYPE's, the largest rise first, and counts what it does not draw", () => {
    const { moves, ...rest } = overview(COPY);
    expect(projectsOverviewSchema.safeParse({ moves, ...rest }).success).toBe(true);
    expect(moves).toMatchObject({ status: 'ok', readAt: READ_AT, source: ['hyperliquid'], reasons: [] });
    expect(moves.data).toMatchObject({ origin: 'third-party-index', from: Date.UTC(2026, 10, 28), to: Date.UTC(2026, 11, 28), days: 30, underFloor: 11, withoutPoint: 0, notRead: 0, floorUsd: 100_000 });
    expect(moves.data!.hype.change).toBeCloseTo(0.0895, 4);
    const rows = moves.data!.rows.map(({ title, change }) => [title, Math.round(change * 1e4) / 1e4]);
    expect(rows).toHaveLength(17);
    expect(rows.slice(0, 3)).toEqual([['Pear protocol', 0.4569], ['Valantis', 0.0737], ['Upshift', 0.0655]]);
    expect(rows[16]).toEqual(['Hyperstable', -0.7299]);
    expect(moves.data!.rows.find(({ title }) => title === 'Kinetiq')).toMatchObject({ fromUsd: 682294389, toUsd: 709782128 });
  });

  it('counts apart a series not read, one without a point, and drops a row that left the directory', () => {
    const copy: MovesCopy = { ...COPY, projects: { ...PROJECTS, removed: 99_999 }, read: { ...without(COPY.read, 'kinetiq'), hyperlend: null, removed: { from: 1e6, to: 1e6 } }, failed: ['kinetiq', 'removed'] };
    const { moves } = overview(copy);
    expect(moves).toMatchObject({ status: 'partial', reasons: [PROJECTS_REASON.MOVES_PARTIAL] });
    expect(moves.data).toMatchObject({ withoutPoint: 1, notRead: 1, underFloor: 11 });
    expect(moves.data!.rows).toHaveLength(15);
  });

  it('is unavailable before the first reading, and stale three days after the end of its window', () => {
    expect(overview(null).moves).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [PROJECTS_REASON.MOVES_NO_COPY], data: null });
    expect(overview(COPY, Date.UTC(2026, 11, 31)).moves.status).toBe('ok');
    expect(overview(COPY, Date.UTC(2026, 11, 31) + 1).moves).toMatchObject({ status: 'stale', reasons: [PROJECTS_REASON.MOVES_STALE] });
  });
});

describe('the series read', () => {
  it('are those of the linked rows with value on Hyperliquid, each once, under the row that names it', () => {
    expect(ROWS).toHaveLength(71);
    expect(Object.keys(PROJECTS)).toHaveLength(28);
    // loopedHYPE is linked to a member of its series, not to the series itself.
    expect(ROWS.find(({ id }) => id === PROJECTS['looping-collective'])).toMatchObject({ title: 'loopedHYPE', defillamaSlug: 'looped-hype' });
    // A second row on a member of Kinetiq's series, older than the row that names the series: drawn once, under the latter.
    const kinetiq = ROWS.find(({ defillamaSlug }) => defillamaSlug === 'kinetiq')!;
    const member = { ...kinetiq, id: 0, defillamaSlug: 'kinetiq-earn' };
    expect(movesProjects([member, ...ROWS], INDEX)).toEqual(PROJECTS);
    expect(movesProjects([member, ...ROWS.filter((row) => row !== kinetiq)], INDEX).kinetiq).toBe(0);
  });
});

describe('the daily loop', () => {
  const TWO = { valantis: PROJECTS.valantis, kinetiq: PROJECTS.kinetiq };
  const make = (over: Partial<ProjectsMovesDeps> = {}) => {
    const clock = { now: READ_AT };
    const store: { copy: MovesCopy | null } = { copy: null };
    const deps = {
      load: async () => store.copy,
      save: async (copy: MovesCopy) => void (store.copy = copy),
      projects: jest.fn(async () => TWO),
      history: jest.fn(async (slug: string): Promise<SeriesPoint[] | null> => SERIES[slug]),
      days: { keep: jest.fn(async () => undefined), clean: jest.fn(async () => undefined) },
      heldCloses: jest.fn(async (): Promise<HeldCloses | null> => ({ readAt: READ_AT, closes: HYPE_CLOSES })),
      readCloses: jest.fn(async (): Promise<[string, number][]> => HYPE_CLOSES),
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
    expect(await service.step()).toEqual({ ...COPY, projects: TWO, read: { kinetiq: COPY.read.kinetiq, valantis: COPY.read.valantis } });
    expect(deps.history.mock.calls).toEqual([['kinetiq'], ['valantis']]);
    expect(deps.wait).toHaveBeenCalledTimes(1);
    // The points of both histories are kept, then the old rows deleted, once.
    expect(deps.days.keep.mock.calls).toEqual([['kinetiq', SERIES.kinetiq, WINDOW.to, READ_AT], ['valantis', SERIES.valantis, WINDOW.to, READ_AT]]);
    expect(deps.days.clean.mock.calls).toEqual([[WINDOW.to]]);
    expect(deps.readCloses).not.toHaveBeenCalled();
    clock.now += 13 * 3_600_000;
    expect(await service.step()).toBeNull();
    expect(deps.history).toHaveBeenCalledTimes(2);
    expect(deps.days.keep).toHaveBeenCalledTimes(2);
    expect(store.copy?.to).toBe(WINDOW.to);
  });

  it('asks again only for the series that failed, and keeps the ends it has', async () => {
    let down = true;
    const history = jest.fn(async (slug: string): Promise<SeriesPoint[] | null> => {
      if (slug === 'valantis' && down) throw new Error('502');
      return SERIES[slug];
    });
    const { service, deps, store } = make({ history });
    await service.step();
    expect(store.copy).toMatchObject({ read: { kinetiq: COPY.read.kinetiq }, failed: ['valantis'] });
    down = false;
    await service.step();
    expect(history.mock.calls).toEqual([['kinetiq'], ['valantis'], ['valantis']]);
    expect(deps.projects).toHaveBeenCalledTimes(1);
    expect(store.copy).toMatchObject({ read: { kinetiq: COPY.read.kinetiq, valantis: COPY.read.valantis }, failed: [] });
  });

  it('leaves the copy of the day before when nothing answers, and does nothing in the first hour or when off', async () => {
    const { service, store, clock } = make({ history: jest.fn().mockRejectedValue(new Error('down')) });
    store.copy = { ...COPY, to: '2026-12-27' };
    expect(await service.step()).toBeNull();
    expect(store.copy.to).toBe('2026-12-27');
    clock.now = Date.UTC(2026, 11, 29, 0, 59);
    const early = make();
    early.clock.now = clock.now;
    expect(await early.service.step()).toBeNull();
    expect(early.deps.projects).not.toHaveBeenCalled();
    expect(await make({ enabled: () => false }).service.step()).toBeNull();
  });

  it('does not take the price of a moment for the close of the day: held closes read before the window ended are left', async () => {
    const end = Date.parse(WINDOW.to);
    // The copy of the HYPE section, last renewed at 00:10 on the 27th: its last row is the price of that minute.
    const running = HYPE_CLOSES.map(([day, close]): [string, number] => [day, day === '2026-12-27' ? 50 : close]);
    const early = make({ heldCloses: async () => ({ readAt: end - DAY + 600_000, closes: running }) });
    await early.service.step();
    expect(early.deps.readCloses).toHaveBeenCalledTimes(1);
    expect(early.store.copy?.hype).toEqual({ from: 63.535, to: 69.223 });
    const after = make({ heldCloses: async () => ({ readAt: end, closes: HYPE_CLOSES }) });
    await after.service.step();
    expect(after.deps.readCloses).not.toHaveBeenCalled();
  });

  it('reads the days it needs from Hyperliquid when the held closes do not have them, and gives up without a price', async () => {
    const { service, deps, store } = make({ heldCloses: async () => { throw new Error('no copy'); } });
    await service.step();
    expect(deps.readCloses).toHaveBeenCalledWith(Date.parse('2026-11-27'), Date.parse(WINDOW.to) - 1);
    expect(store.copy?.hype).toEqual({ from: 63.535, to: 69.223 });
    const none = make({ heldCloses: async () => null, readCloses: async () => [] });
    expect(await none.service.step()).toBeNull();
    expect(none.deps.history).not.toHaveBeenCalled();
    expect(READ_AT - Date.parse(WINDOW.to)).toBeGreaterThan(DAY);
  });
});
