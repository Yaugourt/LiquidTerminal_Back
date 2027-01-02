import { PROJECTS_MOVES_CACHE_KEY, PROJECTS_OVERVIEW_CACHE_KEY, PROJECTS_OVERVIEW_TTL_S, PROJECTS_READ_PAGE, PROJECTS_RETRY_TTL_S } from '../../constants/projects';
import { cacheService } from '../../core/cache.service';
import { prismaContent } from '../../core/prisma.content.service';
import { redisService } from '../../core/redis.service';
import { PROJECTS_REASON, type ProjectsOverview } from '../../contracts/projects/overview';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import { DefiLlamaContextService } from '../defillama/defillama-context.service';
import { buildProjectsOverview, hasProjectsData, type DirectoryRead, type DirectoryRow, type IndexRead } from './projects.overview';
import type { HistoryCopy, StoredDays } from './projects.history';
import { oneRowPerProject } from './projects.rows';
import { loadHistory } from './projects.history.service';
import type { MovesCopy } from './projects.moves';
import { projectsMovesEnabled, projectsTvlDailyEnabled } from './projects.switches';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface ProjectsOverviewDeps {
  readDirectory: () => Promise<DirectoryRead>;
  readIndex: () => Promise<IndexRead>;
  /** The copy the daily loop keeps (`ProjectsMovesService`): a request never causes a read of the histories. */
  loadMoves: () => Promise<MovesCopy | null>;
  /** The stored days, read from the table at most once per `PROJECTS_HISTORY_TTL_S`. */
  loadHistory: () => Promise<HistoryCopy | null>;
  countApprovedPublicGoods: () => Promise<number>;
  /** The readings switched off (`projects.switches.ts`): none when left out. */
  off?: () => { moves: boolean; days: boolean };
  now: () => number;
}

/** The directory, read in pages (rows, their category ids) with the category list. A project typed twice is one row. */
export async function readDirectory(): Promise<DirectoryRead> {
  const readAt = Date.now();
  const rows: DirectoryRow[] = [];
  for (let skip = 0; ; skip += PROJECTS_READ_PAGE) {
    const page = await prismaContent.project.findMany({
      orderBy: { id: 'asc' },
      skip,
      take: PROJECTS_READ_PAGE,
      select: { id: true, title: true, desc: true, logo: true, website: true, token: true, twitter: true, discord: true, telegram: true, createdAt: true, updatedAt: true, defillamaSlug: true, categories: { select: { categoryId: true } } },
    });
    for (const row of page) {
      rows.push({
        id: row.id,
        title: row.title,
        logo: row.logo || null,
        website: row.website,
        createdAt: row.createdAt.getTime(),
        updatedAt: row.updatedAt.getTime(),
        defillamaSlug: row.defillamaSlug,
        categoryIds: row.categories.map((link) => link.categoryId),
        token: row.token,
        twitter: row.twitter,
        discord: row.discord,
        telegram: row.telegram,
        desc: row.desc,
      });
    }
    if (page.length < PROJECTS_READ_PAGE) break;
  }
  const categories = await prismaContent.category.findMany({ select: { id: true, name: true }, orderBy: { id: 'asc' }, take: 1000 });
  const { rows: projects, merged } = oneRowPerProject(rows);
  if (merged.length > 0) logDeduplicator.warn('Projects directory: rows left out, another row is the same project', { rows: merged.map(({ id, into }) => `${id} into ${into}`) });
  return { readAt, rows: projects, merged, categories };
}

/** Our copy of the third-party index through the existing proxy (its own Redis copies, 10 minutes): no new upstream call. */
export const readIndex = (): Promise<IndexRead> => DefiLlamaContextService.getInstance().getProjectsIndex();

/** The kept copy of the TVL histories, or null when there is none yet. */
export async function loadMoves(): Promise<MovesCopy | null> {
  const raw = await redisService.get(PROJECTS_MOVES_CACHE_KEY);
  return raw ? (JSON.parse(raw) as MovesCopy) : null;
}

const defaultDeps = (): ProjectsOverviewDeps => ({
  readDirectory,
  readIndex,
  loadMoves,
  loadHistory,
  countApprovedPublicGoods: () => prismaContent.publicGood.count({ where: { status: 'APPROVED' } }),
  off: () => ({ moves: !projectsMovesEnabled(), days: !projectsTvlDailyEnabled() }),
  now: Date.now,
});

/** The stored days, a failed read told apart from an empty table. */
export const storedDays = (load: () => Promise<HistoryCopy | null>, page: string): Promise<StoredDays> =>
  load().catch((error: unknown) => {
    logDeduplicator.warn(`${page}: the stored days could not be read`, { error: error instanceof Error ? error.message : String(error) });
    return 'not_read' as const;
  });

/** How long an answer is kept: one that misses the stored days because their read failed is built again soon. */
const ttlOf = (built: ProjectsOverview): number => {
  if (!hasProjectsData(built)) return 5;
  return built.history.reasons.includes(PROJECTS_REASON.HISTORY_NOT_READ) ? PROJECTS_RETRY_TTL_S : PROJECTS_OVERVIEW_TTL_S;
};

/**
 * The answer of `GET /projects/overview`: the directory counts, its categories, its creation days, the linked
 * projects with their figures in the third-party index, their TVL over 30 days beside HYPE's price, and their stored days. Built at most once per `PROJECTS_OVERVIEW_TTL_S` (shared
 * through Redis), serialized once per build: a page that polls gets a 304 until the next build.
 */
export class ProjectsOverviewService {
  private static instance: ProjectsOverviewService;

  private held: { overview: string; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: ProjectsOverviewDeps = defaultDeps(), private readonly cached = true) {}

  public static getInstance(): ProjectsOverviewService {
    if (!ProjectsOverviewService.instance) ProjectsOverviewService.instance = new ProjectsOverviewService();
    return ProjectsOverviewService.instance;
  }

  /** Each input on its own: one that fails is missing, the others still build their blocks. */
  public async build(): Promise<ProjectsOverview> {
    const [directory, index, moves, history, approved] = await Promise.all([
      this.deps.readDirectory().catch((error: unknown) => {
        logDeduplicator.warn('Projects overview: the directory could not be read', { error: error instanceof Error ? error.message : String(error) });
        return null;
      }),
      this.deps.readIndex().catch((error: unknown) => {
        logDeduplicator.warn('Projects overview: the third-party index could not be read', { error: error instanceof Error ? error.message : String(error) });
        return null;
      }),
      this.deps.loadMoves().catch((error: unknown) => {
        logDeduplicator.warn('Projects overview: the copy of the TVL histories could not be read', { error: error instanceof Error ? error.message : String(error) });
        return null;
      }),
      storedDays(this.deps.loadHistory, 'Projects overview'),
      this.deps.countApprovedPublicGoods().catch(() => null),
    ]);
    return buildProjectsOverview({ directory, index, moves, history, publicGoodsApproved: approved, off: this.deps.off?.(), now: this.deps.now() });
  }

  /** The serialized answer; null when no block has data (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    const overview = this.cached
      ? await cacheService.getOrSet(PROJECTS_OVERVIEW_CACHE_KEY, () => this.build(), ttlOf)
      : await this.build();
    if (!hasProjectsData(overview)) return null;
    const key = JSON.stringify(overview);
    if (this.held?.overview === key) return this.held.answer;
    const answer = serializeFigures('projects-overview', overview);
    this.held = { overview: key, answer };
    return answer;
  }
}
