import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { priorityFeesGossipDaysGetSchema, priorityFeesOverviewGetSchema, priorityFeesPayersGetSchema } from '../../schemas/priorityFees.schema';
import { PriorityFeesGossipDaysService } from '../../services/priorityFees/priorityFees.gossip-days.service';
import { PriorityFeesOverviewService } from '../../services/priorityFees/priorityFees.overview.service';
import { PriorityFeesPayersService } from '../../services/priorityFees/priorityFees.payers.service';
import { priorityFeesEnabled } from '../../services/priorityFees/priorityFees.switches';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const overview = PriorityFeesOverviewService.getInstance();

/** `PRIORITY_FEES_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (priorityFeesEnabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'Priority fees are switched off', code: 'PRIORITY_FEES_DISABLED' });
});

/**
 * The figures of the Priority fees Overview, one block per panel: the order priority (windows, hourly and daily
 * series, payers, last fills) and the gossip priority (live auctions, auctions over), never added together. 200 as
 * soon as one block has data (a block that has none says so: `status: 'unavailable'`, with its reason), 503 with
 * `Retry-After` when no block has.
 */
router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(priorityFeesOverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await overview.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Priority fees overview not available yet', code: 'PRIORITY_FEES_OVERVIEW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Priority fees overview: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PRIORITY_FEES_OVERVIEW_ERROR' });
    }
  }) as RequestHandler
);

/**
 * Who paid the order priority of each closed day: the share of the largest payers and the new addresses, from the stored
 * days only (contract: `src/contracts/priorityFees/payers.ts`). 200 with an `unavailable` block while nothing is stored.
 */
router.get(
  '/payers/daily',
  marketRateLimiter,
  validateGetRequest(priorityFeesPayersGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await PriorityFeesPayersService.getInstance().answer();
      if (answer) sendWithEtag(req, res, answer);
      else res.status(503).json({ success: false, error: 'Priority fees are switched off', code: 'PRIORITY_FEES_DISABLED' });
    } catch (error) {
      logDeduplicator.error('Priority fees, payers by day: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PRIORITY_FEES_PAYERS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * What the gossip auctions burned each closed day, slot by slot, from the auctions we recorded (contract:
 * `src/contracts/priorityFees/gossip-days.ts`). 200 with an `unavailable` block while no recorded day is over.
 */
router.get(
  '/gossip/daily',
  marketRateLimiter,
  validateGetRequest(priorityFeesGossipDaysGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await PriorityFeesGossipDaysService.getInstance().answer();
      if (answer) sendWithEtag(req, res, answer);
      else res.status(503).json({ success: false, error: 'Priority fees are switched off', code: 'PRIORITY_FEES_DISABLED' });
    } catch (error) {
      logDeduplicator.error('Priority fees, gossip burn by day: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PRIORITY_FEES_GOSSIP_DAILY_ERROR' });
    }
  }) as RequestHandler
);

export default router;
