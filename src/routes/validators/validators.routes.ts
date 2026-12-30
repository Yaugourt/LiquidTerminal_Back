import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { validatorGetSchema, validatorQuerySchema, validatorsHistoryGetSchema, validatorsPageGetSchema } from '../../schemas/validators.schema';
import type { SerializedAnswer } from '../../services/perps/perps.markets';
import { ValidatorsQueueHistoryService } from '../../services/validators/validators.queue-history.service';
import { ValidatorsPagesService } from '../../services/validators/validators.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';
import { validatorsEnabled } from '../../utils/validators-switches';

const router = Router();
const service = ValidatorsPagesService.getInstance();
const queueHistory = ValidatorsQueueHistoryService.getInstance();

/** `VALIDATORS_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (validatorsEnabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'The Validators section is switched off', code: 'VALIDATORS_DISABLED' });
});

const unavailable = (res: Response): void => {
  res.setHeader('Retry-After', '5');
  res.status(503).json({ success: false, error: 'Validators not available yet', code: 'VALIDATORS_UNAVAILABLE' });
};
const failed = (res: Response, page: string, error: unknown): void => {
  logDeduplicator.error('Validators section: the answer could not be built', { page, error: error instanceof Error ? error.message : String(error) });
  res.status(500).json({ success: false, error: 'Internal error', code: 'VALIDATORS_ERROR' });
};

/** 200 as soon as one block has data (a block without any says so), 503 with `Retry-After` when none has. */
const send = (page: string, answerOf: () => Promise<SerializedAnswer | null>): RequestHandler =>
  (async (req: Request, res: Response) => {
    try {
      const answer = await answerOf();
      if (answer) sendWithEtag(req, res, answer);
      else unavailable(res);
    } catch (error) {
      failed(res, page, error);
    }
  }) as RequestHandler;

/** Contracts: `src/contracts/validators/{overview,set,stakers,flows,validator,queue-history}.ts`. */
router.get('/overview', marketRateLimiter, validateGetRequest(validatorsPageGetSchema), send('overview', () => service.overview()));
router.get('/set', marketRateLimiter, validateGetRequest(validatorsPageGetSchema), send('set', () => service.set()));
router.get('/stakers', marketRateLimiter, validateGetRequest(validatorsPageGetSchema), send('stakers', () => service.stakers()));
router.get('/flows', marketRateLimiter, validateGetRequest(validatorsPageGetSchema), send('flows', () => service.flows()));
/** A history kept in our own tables: always 200, and a block that has nothing says why. */
router.get('/queue/history', marketRateLimiter, validateGetRequest(validatorsHistoryGetSchema), send('queue-history', () => queueHistory.history()));
router.get('/validator', marketRateLimiter, validateGetRequest(validatorGetSchema), (async (req: Request, res: Response) => {
  try {
    const outcome = await service.validator(validatorQuerySchema.parse(req.query).address);
    if (outcome.kind === 'ok') sendWithEtag(req, res, outcome.answer);
    else if (outcome.kind === 'unknown') res.status(404).json({ success: false, error: 'No validator has this address', code: 'VALIDATORS_VALIDATOR_UNKNOWN' });
    else unavailable(res);
  } catch (error) {
    failed(res, 'validator', error);
  }
}) as RequestHandler);

export default router;
