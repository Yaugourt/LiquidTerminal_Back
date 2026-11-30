import { Router, Request, Response, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validatePrivyToken } from '../../middleware/authMiddleware';
import { requireAdmin } from '../../middleware/roleMiddleware';
import { validateGetRequest } from '../../middleware/validation';
import { callersQuerySchema } from '../../schemas/callers.schema';
import { callerMeter, isCallerMeterEnabled } from '../../utils/caller-meter';

const router = Router();

/**
 * Who called the API over the last hours (see caller-meter.ts): requests,
 * distinct clients and the busiest client's minute per class and hour, and
 * the routes each class calls. For an admin: it says how the API is used.
 */
router.get(
  '/',
  marketRateLimiter,
  validatePrivyToken as RequestHandler,
  requireAdmin as RequestHandler,
  validateGetRequest(callersQuerySchema),
  (async (req: Request, res: Response) => {
    const hours = req.query.hours === undefined ? 24 : Number(req.query.hours);
    const routes = req.query.routes === undefined ? 100 : Number(req.query.routes);
    const summary = await callerMeter.summary(hours, routes);
    if (!summary) {
      res.status(503).json({ success: false, error: 'Caller counts unavailable', code: 'CALLERS_UNAVAILABLE' });
      return;
    }
    res.json({ success: true, data: { enabled: isCallerMeterEnabled(), ...summary } });
  }) as RequestHandler
);

export default router;
