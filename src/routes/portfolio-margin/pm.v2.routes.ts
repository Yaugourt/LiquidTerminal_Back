import { Router, Request, Response, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { pmAccountsGetSchema, pmAccountsQuerySchema, pmHistoryGetSchema, pmHistoryQuerySchema, pmOverviewGetSchema } from '../../schemas/portfolio-margin.schema';
import { FundingLoanService } from '../../services/portfolio-margin/pm.funding-loan.service';
import { PmOverviewService } from '../../services/portfolio-margin/pm.overview.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

/**
 * The Portfolio margin section (`/portfolio-margin`): the overview, the pages of the accounts found, and the history of a
 * reserve. The accounts are the scan's copy in memory; the reserves (30 s) and the history (5 min) are cached reads of
 * the relay. 200 as soon as a block has data (a block that has none says so with its reason), 503 with `Retry-After`
 * when none has.
 */
const router = Router();
const service = PmOverviewService.getInstance();

const unavailable = (res: Response, error: string, code: string) => {
  res.setHeader('Retry-After', '5');
  res.status(503).json({ success: false, error, code });
};
const failed = (res: Response, context: string, code: string, error: unknown) => {
  logDeduplicator.error(context, { error: error instanceof Error ? error.message : String(error) });
  res.status(500).json({ success: false, error: 'Internal error', code });
};

router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(pmOverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await service.overview();
      if (!answer) return unavailable(res, 'Portfolio margin overview not available yet', 'PM_OVERVIEW_UNAVAILABLE');
      sendWithEtag(req, res, answer);
    } catch (error) {
      failed(res, 'Portfolio margin overview: the answer could not be built', 'PM_OVERVIEW_ERROR', error);
    }
  }) as RequestHandler
);

router.get(
  '/accounts',
  marketRateLimiter,
  validateGetRequest(pmAccountsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { view, page } = pmAccountsQuerySchema.parse(req.query);
      const answer = await service.accountsPage(view, page);
      if (!answer) return unavailable(res, 'Portfolio margin accounts not available yet', 'PM_ACCOUNTS_UNAVAILABLE');
      sendWithEtag(req, res, answer);
    } catch (error) {
      failed(res, 'Portfolio margin accounts: the answer could not be built', 'PM_ACCOUNTS_ERROR', error);
    }
  }) as RequestHandler
);

router.get(
  '/history',
  marketRateLimiter,
  validateGetRequest(pmHistoryGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { token } = pmHistoryQuerySchema.parse(req.query);
      const outcome = await service.history(token);
      if (outcome.kind === 'unknown_token') {
        res.status(404).json({ success: false, error: 'No reserve for this token', code: 'PM_TOKEN_UNKNOWN' });
        return;
      }
      if (outcome.kind === 'unavailable') return unavailable(res, 'Portfolio margin reserves not available yet', 'PM_HISTORY_UNAVAILABLE');
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      failed(res, 'Portfolio margin history: the answer could not be built', 'PM_HISTORY_ERROR', error);
    }
  }) as RequestHandler
);

/** Always 200: with the switch off, or nothing read yet, the block says so (`src/contracts/portfolio-margin/funding-loan.ts`). */
router.get(
  '/funding-vs-loan',
  marketRateLimiter,
  validateGetRequest(pmOverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      sendWithEtag(req, res, await FundingLoanService.getInstance().answer());
    } catch (error) {
      failed(res, 'Portfolio margin funding against loan: the answer could not be built', 'PM_FUNDING_LOAN_ERROR', error);
    }
  }) as RequestHandler
);

export default router;
