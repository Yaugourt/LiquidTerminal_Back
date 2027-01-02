import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { builderCodesBuilderQuerySchema } from '../../contracts/builder-codes/builder';
import { builderCodesBuildersQuerySchema } from '../../contracts/builder-codes/builders';
import { builderCodesTrendsQuerySchema } from '../../contracts/builder-codes/trends';
import { builderCodesBuilderGetSchema, builderCodesBuildersGetSchema, builderCodesOverviewGetSchema, builderCodesTrendsGetSchema } from '../../schemas/builder-codes.schema';
import { BuilderCodesBuilderService } from '../../services/builder-codes/builder-codes.builder.service';
import { BuilderCodesBuildersService } from '../../services/builder-codes/builder-codes.builders.service';
import { BuilderCodesOverviewService } from '../../services/builder-codes/builder-codes.overview.service';
import { BuilderCodesTrendsService } from '../../services/builder-codes/builder-codes.trends.service';
import { builderCodesEnabled } from '../../services/builder-codes/builder-codes.switches';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const overview = BuilderCodesOverviewService.getInstance();
const builders = BuilderCodesBuildersService.getInstance();
const builder = BuilderCodesBuilderService.getInstance();
const trends = BuilderCodesTrendsService.getInstance();

/** `BUILDER_CODES_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (builderCodesEnabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'Builder codes is switched off', code: 'BUILDER_CODES_DISABLED' });
});

/**
 * The figures of the Builder codes Overview, one block per panel, from the totals of the four windows and five rankings
 * of the data indexer, read together and kept a minute. 200 as soon as one block has data (a block that has none says
 * so: `status: 'unavailable'` with its reason), 503 with `Retry-After` when no block has.
 */
router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(builderCodesOverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await overview.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Builder codes overview not available yet', code: 'BUILDER_CODES_OVERVIEW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Builder codes overview: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'BUILDER_CODES_OVERVIEW_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Builders tab: the 100 largest builders of one window (`window`: 1h, 24h, 7d, 30d; default 24h), sorted by the data
 * indexer on `sort` (builderFees, volume, users, fills; default builderFees), with each row's share of the window and the
 * provenance of the names. 503 with `Retry-After` when the ranking could not be read and no copy is kept.
 */
router.get(
  '/builders',
  marketRateLimiter,
  validateGetRequest(builderCodesBuildersGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await builders.get(builderCodesBuildersQuerySchema.parse(req.query));
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Builder ranking not available yet', code: 'BUILDER_CODES_BUILDERS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Builder codes builders: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'BUILDER_CODES_BUILDERS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The page of one builder: its totals over one window (`window`, default 24h) with their changes and its part of all
 * builders, its markets and its ten largest users. Any address of 40 hex digits is read (an address that never routed a
 * fill answers zeros). 503 with `Retry-After` when neither the builder nor its users could be read.
 */
router.get(
  '/builders/:address',
  marketRateLimiter,
  validateGetRequest(builderCodesBuilderGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { window } = builderCodesBuilderQuerySchema.parse(req.query);
      const answer = await builder.get(String(req.params.address), window);
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Builder not available yet', code: 'BUILDER_CODES_BUILDER_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Builder codes builder: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'BUILDER_CODES_BUILDER_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Trends tab: the daily history of builder fees (`range`: 30d, 90d, 180d, all; default 90d) from the stored daily
 * files, as blocks (coverage, fees by builder, builder-user pairs, active builders, concentration, weeks), and the
 * recent windows of the data indexer. A day with no reading is null, never 0. 503 with `Retry-After` when no block has data.
 */
router.get(
  '/trends',
  marketRateLimiter,
  validateGetRequest(builderCodesTrendsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await trends.get(builderCodesTrendsQuerySchema.parse(req.query));
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Builder trends not available yet', code: 'BUILDER_CODES_TRENDS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Builder codes trends: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'BUILDER_CODES_TRENDS_ERROR' });
    }
  }) as RequestHandler
);

export default router;
