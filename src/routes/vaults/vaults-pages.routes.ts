import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { marketRateLimiter, vaultPageRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { userVaultsGetSchema, userVaultsQuerySchema, vaultGetSchema, vaultQuerySchema, vaultsHlpGetSchema, vaultsHlpQuerySchema, vaultsPageGetSchema } from '../../schemas/vaults.schema';
import type { SerializedAnswer } from '../../services/perps/perps.markets';
import { HlpDailyService } from '../../services/vaults/vaults.hlp-daily.service';
import { VaultsPagesService } from '../../services/vaults/vaults.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';
import { vaultsEnabled } from '../../utils/vaults-switches';

const router = Router();
const service = VaultsPagesService.getInstance();

/** `VAULTS_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (vaultsEnabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'The Vaults section is switched off', code: 'VAULTS_DISABLED' });
});

const unavailable = (res: Response): void => {
  res.setHeader('Retry-After', '5');
  res.status(503).json({ success: false, error: 'Vaults not available yet', code: 'VAULTS_UNAVAILABLE' });
};
const failed = (res: Response, page: string, error: unknown): void => {
  logDeduplicator.error('Vaults section: the answer could not be built', { page, error: error instanceof Error ? error.message : String(error) });
  res.status(500).json({ success: false, error: 'Internal error', code: 'VAULTS_ERROR' });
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

/** Contracts: `src/contracts/vaults/{overview,hlp,user-vaults,vault}.ts`. */
router.get('/overview', marketRateLimiter, validateGetRequest(vaultsPageGetSchema), send('overview', () => service.overview()));
router.get('/hlp', marketRateLimiter, validateGetRequest(vaultsHlpGetSchema), send('hlp', (req) => service.hlp(vaultsHlpQuerySchema.parse(req.query).positions === 'all')));
/** Always 200 once Redis answers: what is not collected, or not read yet, its block says (`src/contracts/vaults/hlp-daily.ts`). */
router.get('/hlp/daily', marketRateLimiter, validateGetRequest(vaultsPageGetSchema), send('hlp-daily', () => HlpDailyService.getInstance().answer()));
router.get('/user-vaults', marketRateLimiter, validateGetRequest(userVaultsGetSchema), send('user-vaults', (req) => service.userVaults(userVaultsQuerySchema.parse(req.query))));
router.get('/vault', marketRateLimiter, vaultPageRateLimiter, validateGetRequest(vaultGetSchema), (async (req: Request, res: Response) => {
  try {
    const outcome = await service.vault(vaultQuerySchema.parse(req.query).address);
    if (outcome.kind === 'ok') sendWithEtag(req, res, outcome.answer);
    else if (outcome.kind === 'unknown') res.status(404).json({ success: false, error: 'No vault has this address', code: 'VAULTS_VAULT_UNKNOWN' });
    else unavailable(res);
  } catch (error) {
    failed(res, 'vault', error);
  }
}) as RequestHandler);

export default router;
