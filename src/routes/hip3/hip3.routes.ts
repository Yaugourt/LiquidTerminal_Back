import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { hip3AuctionsGetSchema, hip3AuctionsQuerySchema, hip3OverviewGetSchema, hip3RegistrationsGetSchema, hip3RegistrationsQuerySchema } from '../../schemas/hip3.schema';
import { Hip3AuctionAnswerService } from '../../services/hip3/hip3.auction.answer.service';
import { Hip3OverviewService } from '../../services/hip3/hip3.overview.service';
import { Hip3RegistrationsAnswerService } from '../../services/hip3/hip3.registrations.answer.service';
import { hip3Enabled } from '../../services/hip3/hip3.switches';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const overview = Hip3OverviewService.getInstance();
const registrations = Hip3RegistrationsAnswerService.getInstance();
const auctions = Hip3AuctionAnswerService.getInstance();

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

/**
 * The attempts to register a market on a HIP-3 DEX, newest first, one page of 50: `status` (`ok`, `failed`, `all`),
 * `dex` (a code of the registry, or `none` for the attempts that name no DEX), `window` (`30d`, `90d`, `all`, ending
 * at the digest's read time) and `page`. Filters slice the digest the registrations loop keeps; no request reads
 * the feed or starts any upstream call. An unknown DEX is a 404, a digest not read yet a 503 with `Retry-After`.
 */
router.get(
  '/registrations',
  marketRateLimiter,
  validateGetRequest(hip3RegistrationsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const query = hip3RegistrationsQuerySchema.parse(req.query);
      const outcome = await registrations.get({ status: query.status, dex: query.dex ?? null, window: query.window, page: query.page });
      if (outcome.kind === 'unknown_dex') {
        res.status(404).json({ success: false, error: 'Unknown DEX', code: 'HIP3_DEX_UNKNOWN' });
        return;
      }
      if (outcome.kind === 'no_copy') {
        res.setHeader('Retry-After', '30');
        res.status(503).json({ success: false, error: 'HIP-3 registrations not available yet', code: 'HIP3_REGISTRATIONS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-3 registrations: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_REGISTRATIONS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The deploy auction: the one in progress (its price at Hyperliquid's last read, its slot, how it stands), the past
 * ones (`history`: 20, 50 or 100 newest slots), and the registrations of the `window` by DEX and by cause. Made from
 * the copies the auction loop and the registrations loop keep: no request starts a call to Hyperliquid or the data
 * indexer, whatever its parameters. 200 as soon as one block has data, 503 with `Retry-After` when none has.
 */
router.get(
  '/auctions',
  marketRateLimiter,
  validateGetRequest(hip3AuctionsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const query = hip3AuctionsQuerySchema.parse(req.query);
      const outcome = await auctions.get({ window: query.window, history: query.history });
      if (outcome.kind === 'no_copy') {
        res.setHeader('Retry-After', '30');
        res.status(503).json({ success: false, error: 'HIP-3 auctions not available yet', code: 'HIP3_AUCTIONS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-3 auctions: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_AUCTIONS_ERROR' });
    }
  }) as RequestHandler
);

export default router;
