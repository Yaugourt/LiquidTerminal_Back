import { Router, Request, Response, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { perpsMarketsGetSchema, perpsMarketsQuerySchema } from '../../schemas/perps.schema';
import { MarketsAnswers } from '../../services/perps/perps.markets';
import { PerpsSnapshotService } from '../../services/perps/perps.snapshot.service';
import { logDeduplicator } from '../../utils/logDeduplicator';

const router = Router();
const snapshots = PerpsSnapshotService.getInstance();
const marketsAnswers = new MarketsAnswers();

/**
 * Sends a serialized answer with its ETag; a client that already holds this
 * ETag gets a 304 and no body. `no-cache` makes browsers ask again each time,
 * which is cheap with the ETag.
 */
function sendWithEtag(req: Request, res: Response, answer: { etag: string; json: string }): void {
  res.setHeader('ETag', answer.etag);
  res.setHeader('Cache-Control', 'no-cache');
  if (req.fresh) {
    res.status(304).end();
    return;
  }
  res.status(200).type('application/json').send(answer.json);
}

/**
 * Every tradable perpetual market, native and HIP-3, as one list of rows
 * (open interest in dollars, 24 h change, annual funding, premium, ...), built
 * from the copies the background loops keep: no request starts an upstream
 * call. 200 with the markets of the sources that have a copy (`status:
 * 'partial'` when one is missing), 503 only when none does.
 */
router.get(
  '/markets',
  marketRateLimiter,
  validateGetRequest(perpsMarketsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const snapshot = await snapshots.get();
      if (!snapshot) {
        res.status(503).json({ success: false, error: 'Perps markets not available yet', code: 'PERPS_MARKETS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, marketsAnswers.get(snapshot, perpsMarketsQuerySchema.parse(req.query)));
    } catch (error) {
      logDeduplicator.error('Perps markets: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_MARKETS_ERROR' });
    }
  }) as RequestHandler
);

export default router;
