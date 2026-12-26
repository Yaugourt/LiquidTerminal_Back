import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { spotLaunchesGetSchema, spotMarketsGetSchema, spotOverviewGetSchema, spotTokensGetSchema } from '../../schemas/spot.schemas';
import { SpotLaunchesService } from '../../services/spot/launches/spot.launches.service';
import { SpotMarketsService } from '../../services/spot/markets/spot.markets.service';
import { SpotOverviewService } from '../../services/spot/overview/spot.overview.service';
import { spotEnabled } from '../../services/spot/section/spot.switches';
import { SpotTokensService } from '../../services/spot/tokens/spot.tokens.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const overview = SpotOverviewService.getInstance();
const markets = SpotMarketsService.getInstance();
const tokens = SpotTokensService.getInstance();
const launches = SpotLaunchesService.getInstance();

/** `SPOT_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (spotEnabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'Spot is switched off', code: 'SPOT_DISABLED' });
});

/**
 * The figures of the Spot Overview, one block per panel, made from the spot poller's copy, the section's own copies
 * (token registry, holder checks, daily volumes) and the fee, deploy state and sales copies: no request starts an
 * upstream call or a query. 200 as soon as one block has data (a block that has none says so: `status: 'unavailable'`,
 * with its reason), 503 with `Retry-After` when no block has.
 */
router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(spotOverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await overview.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Spot overview not available yet', code: 'SPOT_OVERVIEW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Spot overview: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'SPOT_OVERVIEW_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The figures of the Spot Markets tab, one block per panel, every pair in one answer: the spot poller's copy and the
 * section's own copies (token registry, daily volumes, order books). As the Overview: no upstream call and no query from
 * a request, 200 as soon as one block has data, 503 with `Retry-After` when no block has.
 */
router.get(
  '/markets',
  marketRateLimiter,
  validateGetRequest(spotMarketsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await markets.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Spot markets not available yet', code: 'SPOT_MARKETS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Spot markets: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'SPOT_MARKETS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The figures of the Spot Tokens tab, one block per panel, every token in one answer: the spot poller's copy and the
 * section's own copies (token registry, holder checks). As the Overview: no upstream call and no query from a request,
 * 200 as soon as one block has data, 503 with `Retry-After` when no block has.
 */
router.get(
  '/tokens',
  marketRateLimiter,
  validateGetRequest(spotTokensGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await tokens.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Spot tokens not available yet', code: 'SPOT_TOKENS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Spot tokens: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'SPOT_TOKENS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The figures of the Spot Launches tab, one block per panel, every sale in one answer: the deploy state, the list of
 * past sales, the held copy of the deploy actions and the section's own copies (token registry). As the Overview: no
 * upstream call and no query from a request, 200 as soon as one block has data, 503 with `Retry-After` when no block has.
 */
router.get(
  '/launches',
  marketRateLimiter,
  validateGetRequest(spotLaunchesGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await launches.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Spot launches not available yet', code: 'SPOT_LAUNCHES_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Spot launches: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'SPOT_LAUNCHES_ERROR' });
    }
  }) as RequestHandler
);

export default router;
