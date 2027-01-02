import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { tradersDistributionGetSchema, tradersDistributionQuerySchema, tradersActivityGetSchema, tradersActivityQuerySchema, tradersLeaderboardGetSchema, tradersLeaderboardQuerySchema, tradersOverviewGetSchema, tradersExposureGetSchema, tradersExposureQuerySchema, tradersDaysGetSchema, tradersDaysQuerySchema, tradersWinRateGetSchema } from '../../schemas/traders.schema';
import { TradersDaysService } from '../../services/traders/traders.days.service';
import { TradersDistributionService } from '../../services/traders/traders.distribution.service';
import { TradersActivityService } from '../../services/traders/traders.activity.service';
import { TradersLeaderboardService } from '../../services/traders/traders.leaderboard.service';
import { TradersExposureService } from '../../services/traders/traders.exposure.service';
import { TradersOverviewService } from '../../services/traders/traders.overview.service';
import { TradersWinRateService } from '../../services/traders/traders.win-rate.service';
import { tradersEnabled } from '../../services/traders/traders.switches';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();

/** `TRADERS_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (tradersEnabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'Traders is switched off', code: 'TRADERS_DISABLED' });
});

/**
 * The figures of the Traders Overview, one block per panel, made from copies other parts of the API keep (the ranking
 * file, the data indexer's rankings and 24 h count behind their shared caches, the hourly samples, the liquidation
 * table, the positioning cohort, the vault list). 200 as soon as one block has data (a block that has none says so:
 * `status: 'unavailable'`, with its reason), 503 with `Retry-After` when no block has.
 */
router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(tradersOverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await TradersOverviewService.getInstance().get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Traders overview not available yet', code: 'TRADERS_OVERVIEW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Traders overview: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'TRADERS_OVERVIEW_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Leaderboard: one choice of source, window, order and page size (see the query schema). The listed accounts are
 * sorted and searched in the API from its copy of the ranking file; the ranked addresses are the data indexer's first
 * 100 of the window behind the shared cache. 503 with `Retry-After` when nothing could be read.
 */
router.get(
  '/leaderboard',
  marketRateLimiter,
  validateGetRequest(tradersLeaderboardGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const query = tradersLeaderboardQuerySchema.parse(req.query);
      const answer = await TradersLeaderboardService.getInstance().get(query);
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Traders leaderboard not available yet', code: 'TRADERS_LEADERBOARD_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Traders leaderboard: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'TRADERS_LEADERBOARD_ERROR' });
    }
  }) as RequestHandler
);

/**
 * Activity: the counts of addresses that traded, the hourly series of the 24 h count (our samples) over a window ending at
 * the last sample, its weekday means, and the data indexer's most active addresses of a window (the poller's copy).
 */
router.get(
  '/activity',
  marketRateLimiter,
  validateGetRequest(tradersActivityGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const query = tradersActivityQuerySchema.parse(req.query);
      const answer = await TradersActivityService.getInstance().get({ series: query.series, hours: query.hours as 1 | 4 | 12 | 24 | 168 });
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Traders activity not available yet', code: 'TRADERS_ACTIVITY_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Traders activity: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'TRADERS_ACTIVITY_ERROR' });
    }
  }) as RequestHandler
);

/**
 * Distribution: the listed accounts of Hyperliquid's ranking file by size, how concentrated value, volume, gains and
 * losses are, results by size class and their spread, for the four windows of the file. Only the file (and the vault list for a count).
 */
router.get(
  '/distribution',
  marketRateLimiter,
  validateGetRequest(tradersDistributionGetSchema),
  (async (req: Request, res: Response) => {
    try {
      tradersDistributionQuerySchema.parse(req.query);
      const answer = await TradersDistributionService.getInstance().get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Traders distribution not available yet', code: 'TRADERS_DISTRIBUTION_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Traders distribution: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'TRADERS_DISTRIBUTION_ERROR' });
    }
  }) as RequestHandler
);

/**
 * Exposure: the open positions of the wallets of the positioning cohort (native markets), by leverage, margin, distance
 * to liquidation and market, the whole list, and our liquidation table over 24 h. Reads the loop's positions copy; no upstream call.
 */
router.get(
  '/exposure',
  marketRateLimiter,
  validateGetRequest(tradersExposureGetSchema),
  (async (req: Request, res: Response) => {
    try {
      tradersExposureQuerySchema.parse(req.query);
      const answer = await TradersExposureService.getInstance().get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Traders exposure not available yet', code: 'TRADERS_EXPOSURE_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Traders exposure: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'TRADERS_EXPOSURE_ERROR' });
    }
  }) as RequestHandler
);

/**
 * Days: the addresses that traded, the fees, the liquidated wallets and the close of Bitcoin, one row per closed UTC day.
 * From our own database and the copies other parts of the API keep; a closed day is counted once for everybody.
 */
router.get(
  '/days',
  marketRateLimiter,
  validateGetRequest(tradersDaysGetSchema),
  (async (req: Request, res: Response) => {
    try {
      tradersDaysQuerySchema.parse(req.query);
      const answer = await TradersDaysService.getInstance().get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Traders days not available yet', code: 'TRADERS_DAYS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Traders days: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'TRADERS_DAYS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * Win rate against result: one entry per tracked trader, from the lists the top traders poller keeps (no read of its own;
 * contract: `src/contracts/traders/win-rate.ts`). 503 with `Retry-After` when no list was ever read.
 */
router.get(
  '/win-rate',
  marketRateLimiter,
  validateGetRequest(tradersWinRateGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await TradersWinRateService.getInstance().get();
      if (!answer) {
        res.setHeader('Retry-After', '30');
        res.status(503).json({ success: false, error: 'Traders win rate not available yet', code: 'TRADERS_WIN_RATE_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Traders win rate: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'TRADERS_WIN_RATE_ERROR' });
    }
  }) as RequestHandler
);

export default router;
