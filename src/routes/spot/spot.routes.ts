import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import {
  spotBookHoursGetSchema,
  spotLaunchesGetSchema,
  spotMarketsGetSchema,
  spotOrderFlowGetSchema,
  spotOverviewGetSchema,
  spotTokenCandlesGetSchema,
  spotTokenCandlesQuerySchema,
  spotTokenGetSchema,
  spotTokenParamsSchema,
  spotTokensGetSchema,
} from '../../schemas/spot.schemas';
import { SpotBookHoursService } from '../../services/spot/book-hours/spot.book-hours.service';
import { SpotLaunchesService } from '../../services/spot/launches/spot.launches.service';
import { SpotMarketsService } from '../../services/spot/markets/spot.markets.service';
import { SpotOrderFlowService } from '../../services/spot/order-flow/spot.order-flow.service';
import { SpotOverviewService } from '../../services/spot/overview/spot.overview.service';
import { spotEnabled } from '../../services/spot/section/spot.switches';
import { SpotTokenService, type SpotCandlesOutcome } from '../../services/spot/token/spot.token.service';
import { SpotTokensService } from '../../services/spot/tokens/spot.tokens.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const overview = SpotOverviewService.getInstance();
const markets = SpotMarketsService.getInstance();
const tokens = SpotTokensService.getInstance();
const launches = SpotLaunchesService.getInstance();
const orderFlow = SpotOrderFlowService.getInstance();
const tokenPage = SpotTokenService.getInstance();
const bookHours = SpotBookHoursService.getInstance();

/** The answers of a token that is not served: unknown (404), an unknown pair of it (404), or nothing read yet (503). */
function sendTokenMiss(res: Response, kind: Exclude<SpotCandlesOutcome['kind'], 'ok'>): void {
  if (kind === 'unknown_token') {
    res.status(404).json({ success: false, error: 'No such spot token', code: 'SPOT_TOKEN_UNKNOWN' });
    return;
  }
  if (kind === 'unknown_pair') {
    res.status(404).json({ success: false, error: 'No such pair of this token', code: 'SPOT_PAIR_UNKNOWN' });
    return;
  }
  res.setHeader('Retry-After', '5');
  res.status(503).json({ success: false, error: 'Spot token not available yet', code: 'SPOT_TOKEN_UNAVAILABLE' });
}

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
 * What a $10,000 market order cost on the most traded pairs at each UTC hour of the day, from our hourly record of the
 * books: one bounded read an hour at most, no upstream call. Always 200: with the record switched off or unreadable the
 * block says so (`status: 'unavailable'`).
 */
router.get(
  '/book-hours',
  marketRateLimiter,
  validateGetRequest(spotBookHoursGetSchema),
  (async (req: Request, res: Response) => {
    try {
      sendWithEtag(req, res, await bookHours.get());
    } catch (error) {
      logDeduplicator.error('Spot book hours: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'SPOT_BOOK_HOURS_ERROR' });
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

/**
 * The figures of the Spot Order flow tab, one block per panel: the spot TWAP orders from the shared TWAP view, and the
 * large and latest trades from the live fills. As the Overview: no upstream call and no query from a request, 200 as
 * soon as one block has data, 503 with `Retry-After` when no block has.
 */
router.get(
  '/order-flow',
  marketRateLimiter,
  validateGetRequest(spotOrderFlowGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await orderFlow.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Spot order flow not available yet', code: 'SPOT_ORDER_FLOW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Spot order flow: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'SPOT_ORDER_FLOW_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The page of one token, by its index: who it is, its pairs with their books and latest trades, the pairs it is the
 * quote of, its supply, where it came from and its perpetual, made from the copies of the section, the token details
 * held and the perp poller's copy: no request starts an upstream call or a query. A bad index is a 400, a token that is
 * not listed a 404, 503 with `Retry-After` while the market is not read.
 */
router.get(
  '/token/:index',
  marketRateLimiter,
  validateGetRequest(spotTokenGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const outcome = await tokenPage.page(spotTokenParamsSchema.parse(req.params).index);
      if (outcome.kind !== 'ok') {
        sendTokenMiss(res, outcome.kind);
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('Spot token: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'SPOT_TOKEN_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The candles of one pair of a token (`pair`, `interval` 1h over 14 days or 1d over 90), from the copy held. Asking
 * keeps the copy read (the service's own tick, never the request): the first answer of a pair says
 * `SPOT_CANDLES_NOT_READ` and a later poll has them.
 */
router.get(
  '/token/:index/candles',
  marketRateLimiter,
  validateGetRequest(spotTokenCandlesGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { pair, interval } = spotTokenCandlesQuerySchema.parse(req.query);
      const outcome = await tokenPage.candles(spotTokenParamsSchema.parse(req.params).index, pair, interval);
      if (outcome.kind !== 'ok') {
        sendTokenMiss(res, outcome.kind);
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('Spot token candles: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'SPOT_TOKEN_CANDLES_ERROR' });
    }
  }) as RequestHandler
);

export default router;
