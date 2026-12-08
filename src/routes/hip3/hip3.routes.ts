import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { hip3OverviewGetSchema } from '../../schemas/hip3.schema';
import { Hip3OverviewService } from '../../services/hip3/hip3.overview.service';
import { hip3Enabled } from '../../services/hip3/hip3.switches';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const overview = Hip3OverviewService.getInstance();

/** `HIP3_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (hip3Enabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'HIP-3 is switched off', code: 'HIP3_DISABLED' });
});

/**
 * The figures of the HIP-3 Overview, one block per panel, made from the Perpetuals market snapshot and the copies
 * beside it (the caps, the shared `allPerpMetas` copy, the spot token names): no request starts an upstream call,
 * a query or a read of Hyperliquid. 200 as soon as one block has data (a block that has none says so:
 * `status: 'unavailable'`, with its reason), 503 with `Retry-After` when no block has.
 */
router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(hip3OverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await overview.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-3 overview not available yet', code: 'HIP3_OVERVIEW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('HIP-3 overview: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_OVERVIEW_ERROR' });
    }
  }) as RequestHandler
);

export default router;
