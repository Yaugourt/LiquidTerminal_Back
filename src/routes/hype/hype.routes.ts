import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { hypePageGetSchema } from '../../schemas/hype.schema';
import type { HypePageName } from '../../services/hype/hype.pages';
import { HypeService } from '../../services/hype/hype.service';
import { hypeEnabled } from '../../services/hype/hype.switches';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const service = HypeService.getInstance();

/** `HYPE_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (hypeEnabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'The HYPE section is switched off', code: 'HYPE_DISABLED' });
});

/** 200 as soon as one block has data (a block without any says so), 503 with `Retry-After` when none has. */
const send = (name: HypePageName): RequestHandler =>
  (async (req: Request, res: Response) => {
    try {
      const answer = await service.get(name);
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: `HYPE ${name} not available yet`, code: 'HYPE_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('HYPE section: the answer could not be built', { page: name, error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HYPE_ERROR' });
    }
  }) as RequestHandler;

/** Contracts: `src/contracts/hype/{overview,supply,buybacks,revenue}.ts`. */
router.get('/overview', marketRateLimiter, validateGetRequest(hypePageGetSchema), send('overview'));
router.get('/supply', marketRateLimiter, validateGetRequest(hypePageGetSchema), send('supply'));
router.get('/buybacks', marketRateLimiter, validateGetRequest(hypePageGetSchema), send('buybacks'));
router.get('/revenue', marketRateLimiter, validateGetRequest(hypePageGetSchema), send('revenue'));

export default router;
