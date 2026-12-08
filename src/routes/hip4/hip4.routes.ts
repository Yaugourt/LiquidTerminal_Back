import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { hip4OverviewGetSchema } from '../../schemas/hip4.schema';
import { Hip4OverviewService } from '../../services/hip4/hip4.overview.service';
import { hip4Enabled } from '../../services/hip4/hip4.switches';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const overview = Hip4OverviewService.getInstance();

/** `HIP4_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (hip4Enabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'HIP-4 is switched off', code: 'HIP4_DISABLED' });
});

/**
 * The figures of the HIP-4 Overview, one block per panel, made from the market list the markets loop keeps in Redis
 * and the contexts the spot poller keeps beside it: no request starts an upstream call or a query. 200 as soon as one
 * block has data (a block that has none says so: `status: 'unavailable'`, with its reason), 503 with `Retry-After`
 * when no block has.
 */
router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(hip4OverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await overview.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-4 overview not available yet', code: 'HIP4_OVERVIEW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('HIP-4 overview: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_OVERVIEW_ERROR' });
    }
  }) as RequestHandler
);

export default router;
