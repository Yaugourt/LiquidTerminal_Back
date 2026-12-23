import { Router, type Request, type RequestHandler, type Response } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { datOverviewGetSchema } from '../../schemas/dat.schema';
import { DatService } from '../../services/dat/dat.service';
import { datEnabled } from '../../utils/dat-switches';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const service = DatService.getInstance();

/** Contract: `src/contracts/dat/overview.ts`. `DAT_ENABLED=false` answers 503 before anything is read. */
router.get('/overview', marketRateLimiter, validateGetRequest(datOverviewGetSchema), (async (req: Request, res: Response) => {
  if (!datEnabled()) {
    res.status(503).json({ success: false, error: 'The DAT page is switched off', code: 'DAT_DISABLED' });
    return;
  }
  try {
    sendWithEtag(req, res, await service.overview());
  } catch (error) {
    logDeduplicator.error('DAT page: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ success: false, error: 'Internal error', code: 'DAT_ERROR' });
  }
}) as RequestHandler);

export default router;
