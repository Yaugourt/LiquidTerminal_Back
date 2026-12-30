import { PROJECTS_CATALOGUE_CACHE_KEY, PROJECTS_CATALOGUE_TTL_S, PROJECTS_MOVES_STALE_MS } from '../../constants/projects';
import { PROJECTS_REASON } from '../../contracts/projects/overview';
import type { CatalogueRow, ProjectPage, ProjectsDirectory } from '../../contracts/projects/catalogue';
import { cacheService } from '../../core/cache.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import type { SerializedAnswer } from '../perps/perps.markets';
import {
  buildCatalogue,
  findBySlug,
  projectFacts,
  projectIndex,
  projectNeighbours,
  projectPeers,
  queryDirectory,
  seriesOf,
  type Catalogue,
  type DirectoryQuery,
} from './projects.catalogue';
import { lastDayMs } from './projects.history';
import { loadSeries, type SeriesCopy } from './projects.history.service';
import type { DirectoryRead, IndexRead } from './projects.overview';
import { readDirectory, readIndex } from './projects.overview.service';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface ProjectsCatalogueDeps {
  readDirectory: () => Promise<DirectoryRead>;
  readIndex: () => Promise<IndexRead>;
  /** The stored days of one series, read from the table at most once per `PROJECTS_HISTORY_TTL_S`. */
  loadSeries: (slug: string) => Promise<SeriesCopy>;
  now: () => number;
}

const unavailable = (reason: string) => ({ status: 'unavailable' as const, readAt: null, source: [], reasons: [reason], data: null });

/**
 * The catalogue behind `GET /projects/directory` and `GET /projects/:slug`: built from one read of the directory and
 * one of the third-party index (through the existing proxy), at most once per `PROJECTS_CATALOGUE_TTL_S`, shared through
 * Redis. Filters, sorts and pages run here on the cached rows, so a client never receives the whole list.
 */
export class ProjectsCatalogueService {
  private static instance: ProjectsCatalogueService;

  constructor(
    private readonly deps: ProjectsCatalogueDeps = { readDirectory, readIndex, loadSeries, now: Date.now },
    private readonly cached = true
  ) {}

  public static getInstance(): ProjectsCatalogueService {
    if (!ProjectsCatalogueService.instance) ProjectsCatalogueService.instance = new ProjectsCatalogueService();
    return ProjectsCatalogueService.instance;
  }

  /** The catalogue, or null when the directory cannot be read. Without the index the rows say `not_read`. */
  public async build(): Promise<Catalogue | null> {
    const [directory, index] = await Promise.all([
      this.deps.readDirectory().catch((error: unknown) => {
        logDeduplicator.warn('Projects catalogue: the directory could not be read', { error: error instanceof Error ? error.message : String(error) });
        return null;
      }),
      this.deps.readIndex().catch((error: unknown) => {
        logDeduplicator.warn('Projects catalogue: the third-party index could not be read', { error: error instanceof Error ? error.message : String(error) });
        return null;
      }),
    ]);
    return directory ? buildCatalogue(directory, index) : null;
  }

  public async catalogue(): Promise<Catalogue | null> {
    if (!this.cached) return this.build();
    return cacheService.getOrSet(PROJECTS_CATALOGUE_CACHE_KEY, () => this.build(), (built: Catalogue | null) => (built ? PROJECTS_CATALOGUE_TTL_S : 5));
  }

  /** One page of the Directory; null when the directory cannot be read (a 503). */
  public async directory(query: DirectoryQuery): Promise<SerializedAnswer | null> {
    const catalogue = await this.catalogue();
    if (!catalogue) return null;
    const reasons = catalogue.indexAt === null ? [PROJECTS_REASON.INDEX_UNAVAILABLE] : [];
    const answer: ProjectsDirectory = {
      asOf: { directoryAt: catalogue.directoryAt, indexAt: catalogue.indexAt },
      list: { status: reasons.length > 0 ? 'partial' : 'ok', readAt: catalogue.directoryAt, source: ['liquidterminal'], reasons, data: queryDirectory(catalogue, query) },
    };
    return serializeFigures('projects-directory', answer);
  }

  /** The stored days of the series the row points to. Its failure costs this block only. */
  private async history(catalogue: Catalogue, row: CatalogueRow): Promise<ProjectPage['history']> {
    const series = seriesOf(catalogue, row);
    if (series === null) return unavailable(PROJECTS_REASON.HISTORY_NO_SERIES);
    const copy = await this.deps.loadSeries(series).catch((error: unknown) => {
      logDeduplicator.warn('Projects catalogue: the stored days of a project could not be read', { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    if (!copy?.history) return unavailable(PROJECTS_REASON.HISTORY_NO_DAYS);
    const priced = copy.history.inHype.some((value) => value !== null);
    const stale = this.deps.now() - lastDayMs(copy.history) > PROJECTS_MOVES_STALE_MS;
    const reasons = [...(stale ? [PROJECTS_REASON.HISTORY_STALE] : []), ...(priced ? [] : [PROJECTS_REASON.HISTORY_NO_HYPE])];
    return { status: stale ? 'stale' : reasons.length > 0 ? 'partial' : 'ok', readAt: copy.readAt, source: priced ? ['hyperliquid'] : [], reasons, data: copy.history };
  }

  /** A project page; `missing` when the slug names no row, null when the directory cannot be read. */
  public async project(slug: string): Promise<SerializedAnswer | 'missing' | null> {
    const catalogue = await this.catalogue();
    if (!catalogue) return null;
    const row = findBySlug(catalogue, slug);
    if (!row) return 'missing';
    const at = catalogue.directoryAt;
    const page: ProjectPage = {
      asOf: { directoryAt: at, indexAt: catalogue.indexAt },
      facts: { status: 'ok', readAt: at, source: ['liquidterminal'], reasons: [], data: projectFacts(row) },
      // The figures are the index's, not ours: no source of ours is named.
      index: catalogue.indexAt === null ? unavailable(PROJECTS_REASON.INDEX_UNAVAILABLE) : { status: 'ok', readAt: catalogue.indexAt, source: [], reasons: [], data: projectIndex(catalogue, row) },
      neighbours: { status: 'ok', readAt: at, source: ['liquidterminal'], reasons: [], data: projectNeighbours(catalogue, row) },
      // Our rows, the index's figures: no source of ours is named.
      peers: catalogue.indexAt === null ? unavailable(PROJECTS_REASON.INDEX_UNAVAILABLE) : { status: 'ok', readAt: catalogue.indexAt, source: [], reasons: [], data: projectPeers(catalogue, row) },
      history: await this.history(catalogue, row),
    };
    return serializeFigures('projects-page', page);
  }
}
