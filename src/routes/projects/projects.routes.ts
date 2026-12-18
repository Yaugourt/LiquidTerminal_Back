import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { projectsDirectoryGetSchema, projectsDirectoryQuerySchema, projectsOverviewGetSchema, projectsPageGetSchema } from '../../schemas/projects.schema';
import { ProjectsCatalogueService } from '../../services/projects/projects.catalogue.service';
import { ProjectsOverviewService } from '../../services/projects/projects.overview.service';
import { projectsEnabled } from '../../services/projects/projects.switches';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const overview = ProjectsOverviewService.getInstance();
const catalogue = ProjectsCatalogueService.getInstance();

/** `PROJECTS_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (projectsEnabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'Projects is switched off', code: 'PROJECTS_DISABLED' });
});

/**
 * The figures of the Projects Overview, one block per panel: the directory counts, its categories, its creation days,
 * and the linked projects with their figures in the third-party index (through the existing proxy and its copies).
 * Built at most every 5 minutes. 200 as soon as one block has data, 503 with `Retry-After` when none has.
 */
router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(projectsOverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await overview.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Projects overview not available yet', code: 'PROJECTS_OVERVIEW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Projects overview: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PROJECTS_OVERVIEW_ERROR' });
    }
  }) as RequestHandler
);

/**
 * One page of the Directory: the rows that match the search, the category and the data filter, in the asked order,
 * with the count of each filter computed from the rows. Built on the cached catalogue (5 minutes); the description of
 * a row is never sent and a search never matches a sentence that names a retired asset.
 */
router.get(
  '/directory',
  marketRateLimiter,
  validateGetRequest(projectsDirectoryGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const query = projectsDirectoryQuerySchema.parse(req.query);
      const answer = await catalogue.directory({ q: query.q, category: query.category ?? null, data: query.data, sort: query.sort, page: query.page, limit: query.limit });
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Projects directory not available yet', code: 'PROJECTS_DIRECTORY_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Projects directory: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PROJECTS_DIRECTORY_ERROR' });
    }
  }) as RequestHandler
);

/** The page of one project, by its slug: what the directory records, its figures in the index, its category neighbours. */
router.get(
  '/:slug',
  marketRateLimiter,
  validateGetRequest(projectsPageGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await catalogue.project(String(req.params.slug));
      if (answer === 'missing') {
        res.status(404).json({ success: false, error: 'No project has this address', code: 'PROJECT_NOT_FOUND' });
        return;
      }
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Projects directory not available yet', code: 'PROJECTS_DIRECTORY_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Projects page: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PROJECTS_PAGE_ERROR' });
    }
  }) as RequestHandler
);

export default router;
