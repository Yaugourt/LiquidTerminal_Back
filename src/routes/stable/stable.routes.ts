import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { stableHistoryGetSchema, stablecoinGetSchema, stablecoinQuerySchema, stablePageGetSchema, stablePegGetSchema, stablePegQuerySchema } from '../../schemas/stable.schema';
import type { SerializedAnswer } from '../../services/perps/perps.markets';
import { StableFlowsHistoryService } from '../../services/stable/stable.flows-history.service';
import { StablecoinsService } from '../../services/stable/stable.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';
import { stableEnabled } from '../../utils/stable-switches';

const router = Router();
const service = StablecoinsService.getInstance();
const flowsHistory = StableFlowsHistoryService.getInstance();

/** `STABLE_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (stableEnabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'The Stablecoins section is switched off', code: 'STABLE_DISABLED' });
});

const unavailable = (res: Response): void => {
  res.setHeader('Retry-After', '5');
  res.status(503).json({ success: false, error: 'Stablecoins not available yet', code: 'STABLE_UNAVAILABLE' });
};
const failed = (res: Response, page: string, error: unknown): void => {
  logDeduplicator.error('Stablecoins section: the answer could not be built', { page, error: error instanceof Error ? error.message : String(error) });
  res.status(500).json({ success: false, error: 'Internal error', code: 'STABLE_ERROR' });
};

/** 200 as soon as one block has data (a block without any says so), 503 with `Retry-After` when none has. */
const send = (page: string, answerOf: (req: Request) => Promise<SerializedAnswer | null>): RequestHandler =>
  (async (req: Request, res: Response) => {
    try {
      const answer = await answerOf(req);
      if (answer) sendWithEtag(req, res, answer);
      else unavailable(res);
    } catch (error) {
      failed(res, page, error);
    }
  }) as RequestHandler;

/** Contracts: `src/contracts/stable/{overview,supply,peg,flows,flows-history,reserve-yield,stablecoin}.ts`. */
router.get('/overview', marketRateLimiter, validateGetRequest(stablePageGetSchema), send('overview', () => service.overview()));
router.get('/supply', marketRateLimiter, validateGetRequest(stablePageGetSchema), send('supply', () => service.supply()));
router.get('/peg', marketRateLimiter, validateGetRequest(stablePegGetSchema), send('peg', (req) => service.peg(stablePegQuerySchema.parse(req.query).history)));
router.get('/flows', marketRateLimiter, validateGetRequest(stablePageGetSchema), send('flows', () => service.flows()));
/** A history kept in our own tables: always 200, and a block that has nothing says why. */
router.get('/flows/history', marketRateLimiter, validateGetRequest(stableHistoryGetSchema), send('flows-history', () => flowsHistory.history()));
router.get('/reserve-yield', marketRateLimiter, validateGetRequest(stablePageGetSchema), send('reserve-yield', () => service.reserveYield()));
router.get('/stablecoin', marketRateLimiter, validateGetRequest(stablecoinGetSchema), (async (req: Request, res: Response) => {
  try {
    const { symbol, history } = stablecoinQuerySchema.parse(req.query);
    const outcome = await service.stablecoin(symbol, history);
    if (outcome.kind === 'ok') sendWithEtag(req, res, outcome.answer);
    else if (outcome.kind === 'notCounted') res.status(404).json({ success: false, error: 'This stablecoin is listed, not counted', code: 'STABLE_NOT_COUNTED', stablecoin: { symbol: outcome.symbol, tokenId: outcome.tokenId } });
    else if (outcome.kind === 'unknown') res.status(404).json({ success: false, error: 'No stablecoin of this section has this symbol', code: 'STABLE_UNKNOWN_SYMBOL' });
    else unavailable(res);
  } catch (error) {
    failed(res, 'stablecoin', error);
  }
}) as RequestHandler);

export default router;
