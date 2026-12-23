import { Router, Request, Response, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { perpsMarketsGetSchema, perpsMarketsQuerySchema, perpsOverviewGetSchema, perpsSeriesGetSchema } from '../../schemas/perps.schema';
import { MarketsAnswers } from '../../services/perps/perps.markets';
import { PerpsOverviewService } from '../../services/perps/perps.overview.service';
import { PerpsSeriesReader } from '../../services/perps/perps.series.reader';
import { PerpsSnapshotService } from '../../services/perps/perps.snapshot.service';
import { logDeduplicator } from '../../utils/logDeduplicator';

const router = Router();
const snapshots = PerpsSnapshotService.getInstance();
const overviews = PerpsOverviewService.getInstance();
const marketsAnswers = new MarketsAnswers();
const seriesReader = PerpsSeriesReader.getInstance();

/** The lines change once an hour: a browser or a CDN may keep an answer this long (seconds). */
const SERIES_MAX_AGE_S = 300;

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

/**
 * The figures of the Perpetuals Overview, one block per panel, from the same
 * snapshot as `/perps/markets` (same `seq`) and a short read of our own
 * liquidation statistics. No request starts an upstream call. 200 as soon as one
 * block has data (a block that has none says so: `status: 'unavailable'`), 503
 * only when no block has.
 */
router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(perpsOverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await overviews.get();
      if (!answer) {
        res.status(503).json({ success: false, error: 'Perps overview not available yet', code: 'PERPS_OVERVIEW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Perps overview: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_OVERVIEW_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The hourly lines the Overview draws, 7 days: prices of the markets it lists
 * and funding of the markets in its funding lists, as the loops keep them in
 * Redis (this route reads that copy and nothing else, never an upstream). An
 * hour with no figure is null; a market with fewer than 24 figures is left out.
 * The lines move once an hour, so the answer may be kept 5 minutes. 503 when no
 * line exists yet (just after a cold start, or the read is switched off).
 */
router.get(
  '/series',
  marketRateLimiter,
  validateGetRequest(perpsSeriesGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const view = await seriesReader.get();
      if (!view) {
        res.status(503).json({ success: false, error: 'Perps series not available yet', code: 'PERPS_SERIES_UNAVAILABLE' });
        return;
      }
      res.setHeader('ETag', view.etag);
      res.setHeader('Cache-Control', `public, max-age=${SERIES_MAX_AGE_S}`);
      if (req.fresh) {
        res.status(304).end();
        return;
      }
      res.status(200).type('application/json').send(view.json);
    } catch (error) {
      logDeduplicator.error('Perps series: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_SERIES_ERROR' });
    }
  }) as RequestHandler
);

export default router;
