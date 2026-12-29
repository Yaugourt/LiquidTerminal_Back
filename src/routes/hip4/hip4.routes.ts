import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { hip4ActivityGetSchema, hip4CalibrationGetSchema, hip4DeployerGetSchema, hip4DeployerParamsSchema, hip4DeployersGetSchema, hip4FillsGetSchema, hip4FillsQuerySchema, hip4MarketCandlesGetSchema, hip4MarketCandlesQuerySchema, hip4MarketGetSchema, hip4MarketParamsSchema, hip4MarketsGetSchema, hip4MarketsQuerySchema, hip4OddsMovesGetSchema, hip4OverviewGetSchema, hip4SettledGetSchema, hip4SettledQuerySchema } from '../../schemas/hip4.schema';
import { Hip4ActivityHistoryService } from '../../services/hip4/hip4.activity-history.service';
import { Hip4ActivityService } from '../../services/hip4/hip4.activity.service';
import { Hip4CalibrationService } from '../../services/hip4/hip4.calibration.service';
import { Hip4DeployerService } from '../../services/hip4/hip4.deployer.service';
import { Hip4DeployersService } from '../../services/hip4/hip4.deployers.service';
import { Hip4FillsService } from '../../services/hip4/hip4.fills.service';
import { Hip4MarketPageService } from '../../services/hip4/hip4.market-page.service';
import { Hip4MarketsTabService } from '../../services/hip4/hip4.markets-tab.service';
import { HIP4_FILLS_LIMIT_MAX, HIP4_MARKETS_PAGE_SIZES } from '../../constants/hip4';
import { Hip4OddsMovesService } from '../../services/hip4/hip4.odds-moves.service';
import { Hip4OverviewService } from '../../services/hip4/hip4.overview.service';
import { Hip4SettledService } from '../../services/hip4/hip4.settled.service';
import { hip4Enabled } from '../../services/hip4/hip4.switches';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const overview = Hip4OverviewService.getInstance();
const deployers = Hip4DeployersService.getInstance();
const deployer = Hip4DeployerService.getInstance();
const fills = Hip4FillsService.getInstance();
const marketsTab = Hip4MarketsTabService.getInstance();
const settled = Hip4SettledService.getInstance();
const activity = Hip4ActivityService.getInstance();
const activityHistory = Hip4ActivityHistoryService.getInstance();
const marketPage = Hip4MarketPageService.getInstance();
const oddsMoves = Hip4OddsMovesService.getInstance();

/** `HIP4_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (hip4Enabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'HIP-4 is switched off', code: 'HIP4_DISABLED' });
});

/**
 * The figures of the HIP-4 Overview, one block per panel, made from the market list the markets loop keeps in Redis
 * and the contexts the spot poller keeps beside it: no request starts an upstream call or a query. 200 as soon as one
 * block has data (a block that has none says so: `status: 'unavailable'`, with its reason), 503 with `Retry-After`
 * when no block has.
 */
router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(hip4OverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await overview.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-4 overview not available yet', code: 'HIP4_OVERVIEW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('HIP-4 overview: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_OVERVIEW_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The outcomes whose odds moved the most over 24 hours and 7 days, from our hourly record of the mids, named from the
 * market list copy: one bounded read every 10 minutes at most, no upstream call. Always 200: with the record switched off
 * or unreadable the block says so (`status: 'unavailable'`).
 */
router.get(
  '/odds-moves',
  marketRateLimiter,
  validateGetRequest(hip4OddsMovesGetSchema),
  (async (req: Request, res: Response) => {
    try {
      sendWithEtag(req, res, await oddsMoves.get());
    } catch (error) {
      logDeduplicator.error('HIP-4 odds moves: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_ODDS_MOVES_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Deployers tab: the registry's entries and `protocol` with their markets, contracts and collateral, the shares of the
 * section, the delegations of permissions and the fee scales, made from the market list the markets loop keeps and the
 * contexts the spot poller keeps: no request starts an upstream call or a query. The amounts of fees and the results held
 * are not read yet: their blocks say so. 200 as soon as one block has data, 503 with `Retry-After` when none has.
 */
router.get(
  '/deployers',
  marketRateLimiter,
  validateGetRequest(hip4DeployersGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await deployers.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-4 deployers not available yet', code: 'HIP4_DEPLOYERS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('HIP-4 deployers: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_DEPLOYERS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The page of one deployer (`:venue` is a name of the registry or `protocol`, case does not matter): identity, markets,
 * delegations, fee scales. A name the registry does not know is a 404 (`HIP4_DEPLOYER_UNKNOWN`) decided before the
 * contexts or any answer are read; a registry entry with no open market and `protocol` answer 200. Same inputs as the tab,
 * no upstream call. 503 with `Retry-After` when the registry cannot be known yet.
 */
router.get(
  '/deployers/:venue',
  marketRateLimiter,
  validateGetRequest(hip4DeployerGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { venue } = hip4DeployerParamsSchema.parse(req.params);
      const outcome = await deployer.get(venue);
      if (outcome.kind === 'unknown_deployer') {
        res.status(404).json({ success: false, error: 'Unknown deployer', code: 'HIP4_DEPLOYER_UNKNOWN' });
        return;
      }
      if (outcome.kind === 'unavailable') {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-4 deployer not available yet', code: 'HIP4_DEPLOYER_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-4 deployer: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_DEPLOYER_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Markets tab: the ribbon, the closing schedule and the markets awaiting their result over every listed market, and
 * the filtered, sorted page of the list, made from the same copies as the Overview and the last trades of the live fills:
 * no request starts an upstream call or a query. A deployer the registry does not know is a 404
 * (`HIP4_DEPLOYER_UNKNOWN`). 503 with `Retry-After` when there is no market list yet.
 */
router.get(
  '/markets',
  marketRateLimiter,
  validateGetRequest(hip4MarketsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const query = hip4MarketsQuerySchema.parse(req.query);
      const outcome = await marketsTab.get({
        category: query.category ?? null,
        deployer: query.deployer ?? null,
        status: query.status ?? null,
        closes: query.closes ?? null,
        q: query.q?.trim() || null,
        sort: query.sort ?? 'contracts',
        dir: query.dir ?? null,
        page: query.page ?? 1,
        size: query.size ?? HIP4_MARKETS_PAGE_SIZES[0],
      });
      if (outcome.kind === 'unknown_deployer') {
        res.status(404).json({ success: false, error: 'Unknown deployer', code: 'HIP4_DEPLOYER_UNKNOWN' });
        return;
      }
      if (outcome.kind === 'unavailable') {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-4 markets not available yet', code: 'HIP4_MARKETS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-4 markets: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_MARKETS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Settled tab: the results the settlement tracker holds (figures, results per day, the breakdowns, the filtered,
 * sorted page of the list) and the markets awaiting their result, from the same copies as the other tabs: no request
 * starts an upstream call or a query. A deployer neither the registry nor a result carries is a 404
 * (`HIP4_DEPLOYER_UNKNOWN`). 503 with `Retry-After` when there is neither a result nor a market list yet.
 */
router.get(
  '/settled',
  marketRateLimiter,
  validateGetRequest(hip4SettledGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const query = hip4SettledQuerySchema.parse(req.query);
      const outcome = await settled.get({
        category: query.category ?? null,
        deployer: query.deployer ?? null,
        result: query.result ?? null,
        detail: query.detail ?? null,
        q: query.q?.trim() || null,
        sort: query.sort ?? 'settled',
        dir: query.dir ?? null,
        page: query.page ?? 1,
        size: query.size ?? HIP4_MARKETS_PAGE_SIZES[0],
      });
      if (outcome.kind === 'unknown_deployer') {
        res.status(404).json({ success: false, error: 'Unknown deployer', code: 'HIP4_DEPLOYER_UNKNOWN' });
        return;
      }
      if (outcome.kind === 'unavailable') {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-4 settled markets not available yet', code: 'HIP4_SETTLED_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-4 settled: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_SETTLED_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The newest lines of the live fills, from the RAM of the consumer of the socket the back already holds: no request
 * starts an upstream call or a query. A line is one side of a trade (the two share `tid`); filters are checked against
 * the market list first (404 `HIP4_MARKET_UNKNOWN` / `HIP4_DEPLOYER_UNKNOWN`). 503 with `Retry-After` and the reasons
 * when the consumer is off, has never reached the stream, or a filter cannot be checked for lack of a market list.
 */
router.get(
  '/fills',
  marketRateLimiter,
  validateGetRequest(hip4FillsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const query = hip4FillsQuerySchema.parse(req.query);
      const outcome = await fills.get({
        market: query.market ?? null,
        deployer: query.deployer ?? null,
        min: query.min ?? 0,
        kind: query.kind ?? 'trade',
        limit: query.limit ?? HIP4_FILLS_LIMIT_MAX,
      });
      if (outcome.kind === 'unknown_market') {
        res.status(404).json({ success: false, error: 'Unknown market', code: 'HIP4_MARKET_UNKNOWN' });
        return;
      }
      if (outcome.kind === 'unknown_deployer') {
        res.status(404).json({ success: false, error: 'Unknown deployer', code: 'HIP4_DEPLOYER_UNKNOWN' });
        return;
      }
      if (outcome.kind === 'unavailable') {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-4 fills not available', code: 'HIP4_FILLS_UNAVAILABLE', reasons: outcome.reasons });
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-4 fills: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_FILLS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Activity tab, what moves by the minute: the last day of the provider's series, where the contracts of the last
 * 24 hours are, the most traded markets and the fill sizes counted on the live stream. Copies and RAM only: no request
 * starts an upstream call or a query. 200 as soon as one block has data, 503 with `Retry-After` when none has.
 */
router.get(
  '/activity',
  marketRateLimiter,
  validateGetRequest(hip4ActivityGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await activity.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-4 activity not available yet', code: 'HIP4_ACTIVITY_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('HIP-4 activity: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_ACTIVITY_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Activity tab, the days and the hours of the day, from the two copies of the provider's series: no request starts
 * an upstream call. 200 as soon as one block has data, 503 with `Retry-After` when neither has.
 */
router.get(
  '/activity/history',
  marketRateLimiter,
  validateGetRequest(hip4ActivityGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await activityHistory.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-4 activity history not available yet', code: 'HIP4_ACTIVITY_HISTORY_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('HIP-4 activity history: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_ACTIVITY_HISTORY_ERROR' });
    }
  }) as RequestHandler
);

/** The 404 and the 503 the two routes of a market's page share. */
function sendMarketMiss(res: Response, kind: 'unknown_market' | 'unknown_outcome' | 'unavailable'): void {
  if (kind === 'unknown_market') {
    res.status(404).json({ success: false, error: 'Unknown market', code: 'HIP4_MARKET_UNKNOWN' });
    return;
  }
  if (kind === 'unknown_outcome') {
    res.status(404).json({ success: false, error: 'Unknown outcome of this market', code: 'HIP4_OUTCOME_UNKNOWN' });
    return;
  }
  res.setHeader('Retry-After', '5');
  res.status(503).json({ success: false, error: 'HIP-4 market not available yet', code: 'HIP4_MARKET_UNAVAILABLE' });
}

/**
 * The page of one market, a question or an outcome no question lists: its head, its outcomes with the two sides and
 * their last trades, its rules, and its stored result once settled. A named outcome of a question is answered with its
 * question (`asked` says what was asked). Made from the market list, the contexts, the last trades and the results
 * held: no request starts an upstream call or a query. 404 (`HIP4_MARKET_UNKNOWN`) when neither the list nor the
 * results have the pair, 503 with `Retry-After` while one of them has not been read. The order book is not here (the
 * page reads Hyperliquid's socket), the latest trades are `/fills?market=`.
 */
router.get(
  '/market/:kind/:id',
  marketRateLimiter,
  validateGetRequest(hip4MarketGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const outcome = await marketPage.page(hip4MarketParamsSchema.parse(req.params));
      if (outcome.kind !== 'ok') {
        sendMarketMiss(res, outcome.kind);
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-4 market: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_MARKET_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The hourly candles of the first side of one outcome of a market, 14 days, from the copy held. Asking keeps the copy
 * read (the service's own tick, never the request): the first answer of an outcome says `HIP4_CANDLES_NOT_READ` and the
 * next poll has them. 404 `HIP4_OUTCOME_UNKNOWN` when the outcome is not one of the market's.
 */
router.get(
  '/market/:kind/:id/candles',
  marketRateLimiter,
  validateGetRequest(hip4MarketCandlesGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { outcome: outcomeId } = hip4MarketCandlesQuerySchema.parse(req.query);
      const outcome = await marketPage.candles(hip4MarketParamsSchema.parse(req.params), outcomeId);
      if (outcome.kind !== 'ok') {
        sendMarketMiss(res, outcome.kind);
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-4 candles: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_CANDLES_ERROR' });
    }
  }) as RequestHandler
);

/** Always 200 once Redis answers: with the switch off, or nothing read yet, the block says so (`src/contracts/hip4/calibration.ts`). */
router.get(
  '/calibration',
  marketRateLimiter,
  validateGetRequest(hip4CalibrationGetSchema),
  (async (req: Request, res: Response) => {
    try {
      sendWithEtag(req, res, await Hip4CalibrationService.getInstance().answer());
    } catch (error) {
      logDeduplicator.error('HIP-4 calibration: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP4_CALIBRATION_ERROR' });
    }
  }) as RequestHandler
);

export default router;
