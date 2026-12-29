import { Router, Request, Response, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import {
  perpsFundingGetSchema,
  perpsFundingHeatGetSchema,
  perpsFundingHeatQuerySchema,
  perpsFundingHistoryGetSchema,
  perpsFundingHistoryQuerySchema,
  perpsLiquidationsGetSchema,
  perpsLiquidityGetSchema,
  perpsLiquidityHistoryGetSchema,
  perpsLiquidityHistoryQuerySchema,
  perpsLiquidityMarketGetSchema,
  perpsLiquidityMarketQuerySchema,
  perpsLiquidityQuerySchema,
  perpsLiquidationsMarketGetSchema,
  perpsLiquidationsMarketQuerySchema,
  perpsLiquidationsQuerySchema,
  perpsMarketGetSchema,
  perpsMarketParamsSchema,
  perpsMarketQuerySchema,
  perpsMarketsGetSchema,
  perpsMarketsQuerySchema,
  perpsOiGetSchema,
  perpsOiHistoryGetSchema,
  perpsOiHistoryQuerySchema,
  perpsOrderFlowGetSchema,
  perpsOrderFlowQuerySchema,
  perpsOverviewGetSchema,
  perpsPositioningCoinGetSchema,
  perpsPositioningCoinQuerySchema,
  perpsPositioningGetSchema,
  perpsPositioningHip3LeaderboardGetSchema,
  perpsPositioningMarketGetSchema,
  perpsPositioningMarketQuerySchema,
  perpsPositioningLeaderboardGetSchema,
  perpsPositioningLeaderboardQuerySchema,
  perpsPositioningQuerySchema,
  perpsPriceHistoryGetSchema,
  perpsStopBookGetSchema,
  perpsPriceHistoryQuerySchema,
  perpsSeriesGetSchema,
} from '../../schemas/perps.schema';
import { PerpsFundingHeatService } from '../../services/perps/perps.funding-heat.service';
import { PerpsFundingHistoryService } from '../../services/perps/perps.funding-history.service';
import { PerpsFundingService } from '../../services/perps/perps.funding.service';
import { PerpsLiquidityAnswerService } from '../../services/perps/perps.liquidity.answer.service';
import { PerpsLiquidityHistoryService } from '../../services/perps/perps.liquidity.history.service';
import { PerpsLiquidationsPageService } from '../../services/perps/perps.liquidations-page.service';
import { PerpsMarketLiquidationsService } from '../../services/perps/perps.liquidations-market.service';
import { PerpsMarketPageService } from '../../services/perps/perps.market.service';
import { MarketsAnswers } from '../../services/perps/perps.markets';
import { PerpsOiHistoryService } from '../../services/perps/perps.oi-history.service';
import { PerpsOiService } from '../../services/perps/perps.oi.service';
import { PerpsOrderFlowService } from '../../services/perps/perps.order-flow.service';
import { PerpsOverviewService } from '../../services/perps/perps.overview.service';
import { PerpsPositioningLeaderboardService } from '../../services/perps/perps.positioning-leaderboard.service';
import { PerpsPositioningService } from '../../services/perps/perps.positioning.service';
import { PerpsPriceHistoryService } from '../../services/perps/perps.price-history.service';
import { PerpsSeriesReader } from '../../services/perps/perps.series.reader';
import { PerpsSnapshotService } from '../../services/perps/perps.snapshot.service';
import { PerpsStopBookService } from '../../services/perps/perps.stop-book.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const snapshots = PerpsSnapshotService.getInstance();
const overviews = PerpsOverviewService.getInstance();
const marketsAnswers = new MarketsAnswers();
const seriesReader = PerpsSeriesReader.getInstance();
const liquidationsPage = PerpsLiquidationsPageService.getInstance();
const marketLiquidations = PerpsMarketLiquidationsService.getInstance();
const funding = PerpsFundingService.getInstance();
const fundingHeat = PerpsFundingHeatService.getInstance();
const fundingHistory = PerpsFundingHistoryService.getInstance();
const openInterest = PerpsOiService.getInstance();
const openInterestHistory = PerpsOiHistoryService.getInstance();
const liquidity = PerpsLiquidityAnswerService.getInstance();
const liquidityHistory = PerpsLiquidityHistoryService.getInstance();
const positioning = PerpsPositioningService.getInstance();
const orderFlow = PerpsOrderFlowService.getInstance();
const marketPage = PerpsMarketPageService.getInstance();
const priceHistory = PerpsPriceHistoryService.getInstance();
const positioningRankings = PerpsPositioningLeaderboardService.getInstance();

/** The lines change once an hour: a browser or a CDN may keep an answer this long (seconds). */
const SERIES_MAX_AGE_S = 300;

/**
 * Every tradable perpetual market, native and HIP-3, as one list of rows
 * (open interest in dollars, 24 h change, annual funding, premium, ...), built
 * from the copies the background loops keep: no request starts an upstream
 * call. 200 with the markets of the sources that have a copy (`status:
 * 'partial'` when one is missing), 503 only when none does.
 */
router.get(
  '/markets',
  marketRateLimiter,
  validateGetRequest(perpsMarketsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const snapshot = await snapshots.get();
      if (!snapshot) {
        res.status(503).json({ success: false, error: 'Perps markets not available yet', code: 'PERPS_MARKETS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, marketsAnswers.get(snapshot, perpsMarketsQuerySchema.parse(req.query)));
    } catch (error) {
      logDeduplicator.error('Perps markets: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_MARKETS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The figures of the Perpetuals Overview, one block per panel, from the same
 * snapshot as `/perps/markets` (same `seq`) and a short read of our own
 * liquidation statistics. No request starts an upstream call. 200 as soon as one
 * block has data (a block that has none says so: `status: 'unavailable'`), 503
 * only when no block has.
 */
router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(perpsOverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await overviews.get();
      if (!answer) {
        res.status(503).json({ success: false, error: 'Perps overview not available yet', code: 'PERPS_OVERVIEW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Perps overview: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_OVERVIEW_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The hourly lines the Overview draws, 7 days: prices of the markets it lists
 * and funding of the markets in its funding lists, as the loops keep them in
 * Redis (this route reads that copy and nothing else, never an upstream). An
 * hour with no figure is null; a market with fewer than 24 figures is left out.
 * The lines move once an hour, so the answer may be kept 5 minutes. 503 when no
 * line exists yet (just after a cold start, or the read is switched off).
 */
router.get(
  '/series',
  marketRateLimiter,
  validateGetRequest(perpsSeriesGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const view = await seriesReader.get();
      if (!view) {
        res.status(503).json({ success: false, error: 'Perps series not available yet', code: 'PERPS_SERIES_UNAVAILABLE' });
        return;
      }
      res.setHeader('ETag', view.etag);
      res.setHeader('Cache-Control', `public, max-age=${SERIES_MAX_AGE_S}`);
      if (req.fresh) {
        res.status(304).end();
        return;
      }
      res.status(200).type('application/json').send(view.json);
    } catch (error) {
      logDeduplicator.error('Perps series: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_SERIES_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Liquidations tab: totals, sides, the market table, size classes, the largest events, the busiest
 * minutes, the timeline and the state of the table, for one of four periods and one of three scopes
 * (twelve answers). Each is read from the copy a scheduler view keeps of our own historical database:
 * no request starts a query and nothing is asked of an upstream. 503 while the period has no copy yet.
 */
router.get(
  '/liquidations',
  marketRateLimiter,
  validateGetRequest(perpsLiquidationsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { period, scope } = perpsLiquidationsQuerySchema.parse(req.query);
      const answer = await liquidationsPage.get(period, scope);
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Perps liquidations not available yet', code: 'PERPS_LIQUIDATIONS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Perps liquidations: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_LIQUIDATIONS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * One market's liquidations over 24 h, 7 d or 30 d. The market must be in the market list or have had a
 * liquidation in the last 30 days (404 otherwise, before any cache key or query exists); the figures are a
 * shared copy read again at most once per TTL, one query at a time per market and two at once in all. 503
 * when no copy is kept and no slot is free.
 */
router.get(
  '/liquidations/market',
  marketRateLimiter,
  validateGetRequest(perpsLiquidationsMarketGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { market, window } = perpsLiquidationsMarketQuerySchema.parse(req.query);
      const result = await marketLiquidations.get(market, window);
      if (result.kind === 'ok') {
        sendWithEtag(req, res, result.answer);
      } else if (result.kind === 'unknown') {
        res.status(404).json({ success: false, error: 'Unknown market', code: 'PERPS_MARKET_UNKNOWN' });
      } else {
        res.setHeader('Retry-After', result.kind === 'warming' ? '5' : '2');
        res.status(503).json({ success: false, error: 'Market liquidations not available now', code: 'PERPS_MARKET_LIQUIDATIONS_UNAVAILABLE' });
      }
    } catch (error) {
      logDeduplicator.error('Perps market liquidations: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_MARKET_LIQUIDATIONS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Funding tab: the headline, the highest and lowest rates, the dollars paid a day, the same asset on
 * several venues, the cuts by DEX and category, the sign flips and each market's average rate over 24 h, 7 d
 * and 30 d. The live blocks come from the market snapshot, the history blocks from a copy a scheduler view
 * keeps of our own hourly table: no request starts a query and nothing is asked of an upstream. 503 while there
 * is no market snapshot (or the page is switched off); a history block that has no data yet says so itself.
 */
router.get(
  '/funding',
  marketRateLimiter,
  validateGetRequest(perpsFundingGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await funding.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Perps funding not available yet', code: 'PERPS_FUNDING_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Perps funding: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_FUNDING_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The hourly funding of the largest markets by open interest (at most 60) on one shared axis of hours, over
 * `days=7|14`: a heat grid, with the basis (paid or sampled rates) and the coverage of each market. A copy the
 * scheduler keeps of our own hourly table, refreshed once an hour: no request starts a query and nothing is
 * asked of an upstream. 503 only when the page is switched off; before a first copy the grid block says
 * `unavailable` itself.
 */
router.get(
  '/funding/heat',
  marketRateLimiter,
  validateGetRequest(perpsFundingHeatGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { days } = perpsFundingHeatQuerySchema.parse(req.query);
      const answer = await fundingHeat.get(days);
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Perps funding not available now', code: 'PERPS_FUNDING_HEAT_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Perps funding: the heat grid could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_FUNDING_HEAT_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The hourly funding rates of one market (`market=<id>`) over `days=7|14|30|90`, as parallel arrays with the
 * basis, the gaps and what the table covers. The market must be in the market list (404 otherwise, before any
 * cache key or query exists); a series is a shared copy read again at most once per TTL, one read at a time per
 * key and two at once in all. 503 when no copy is kept and no slot is free.
 */
router.get(
  '/funding/history',
  marketRateLimiter,
  validateGetRequest(perpsFundingHistoryGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { market, days } = perpsFundingHistoryQuerySchema.parse(req.query);
      const result = await fundingHistory.get(market, days);
      if (result.kind === 'ok') {
        sendWithEtag(req, res, result.answer);
      } else if (result.kind === 'unknown') {
        res.status(404).json({ success: false, error: 'Unknown market', code: 'PERPS_MARKET_UNKNOWN' });
      } else {
        res.setHeader('Retry-After', result.kind === 'warming' ? '5' : '2');
        res.status(503).json({ success: false, error: 'Perps funding history not available now', code: 'PERPS_FUNDING_HISTORY_UNAVAILABLE' });
      }
    } catch (error) {
      logDeduplicator.error('Perps funding: a history could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_FUNDING_HISTORY_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Open interest tab: the totals and their change, by DEX and by category, how concentrated the open
 * interest is, the markets that moved most, the markets at their cap and every market's own change. The live
 * figures come from the market snapshot, the changes from a copy a scheduler view keeps of our own hourly
 * table: no request starts a query and nothing is asked of an upstream. 503 while there is no market snapshot
 * (or the page is switched off); a block that has no data yet says so itself.
 */
router.get(
  '/oi',
  marketRateLimiter,
  validateGetRequest(perpsOiGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await openInterest.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Perps open interest not available yet', code: 'PERPS_OI_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Perps open interest: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_OI_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The hourly open interest of one perimeter (`scope=all|native|hip3`) or of one market (`market=<id>`) over
 * 24, 168, 720, 2160 or 8760 hours, as parallel arrays with the gaps and what the table covers. The market must
 * be in the market list (404 otherwise, before any cache key or query exists); a series is a shared copy read
 * again at most once per TTL, one read at a time per key and two at once in all. 503 when no copy is kept and no
 * slot is free.
 */
router.get(
  '/oi/history',
  marketRateLimiter,
  validateGetRequest(perpsOiHistoryGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { subject, hours } = perpsOiHistoryQuerySchema.parse(req.query);
      const result = await openInterestHistory.get(subject, hours);
      if (result.kind === 'ok') {
        sendWithEtag(req, res, result.answer);
      } else if (result.kind === 'unknown') {
        res.status(404).json({ success: false, error: 'Unknown market', code: 'PERPS_MARKET_UNKNOWN' });
      } else {
        res.setHeader('Retry-After', result.kind === 'warming' ? '5' : '2');
        res.status(503).json({ success: false, error: 'Perps open interest history not available now', code: 'PERPS_OI_HISTORY_UNAVAILABLE' });
      }
    } catch (error) {
      logDeduplicator.error('Perps open interest: a history could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_OI_HISTORY_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Liquidity tab: how deep each market's order book is within 10, 50 and 100 basis points of the mid on each
 * side (`rows`), those depths summed by DEX with the median spread (`groups`) and what a market order of $10 K,
 * $100 K and $1 M costs (`cost`). `scope=top|all` and `sort=depth50|spread|cost100k`. The figures are the last
 * reads of the books loop (kept in Redis) and the market snapshot: no request starts a book read, a query or an
 * upstream call. 503 while there is no market snapshot (or the page is switched off); a block with no data yet says so itself.
 */
router.get(
  '/liquidity',
  marketRateLimiter,
  validateGetRequest(perpsLiquidityGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { scope, sort } = perpsLiquidityQuerySchema.parse(req.query);
      const answer = await liquidity.get(scope, sort);
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Perps liquidity not available yet', code: 'PERPS_LIQUIDITY_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Perps liquidity: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_LIQUIDITY_ERROR' });
    }
  }) as RequestHandler
);

/**
 * One market's row of the Liquidity list: its depth within 10, 50 and 100 bp with both bounds, spread, mid, order cost,
 * tier, read time, reasons and its rank under `sort`, for a page that is about one market and must not download the
 * 364 KB list. Same copies, same builder and same figures as its row of `GET /perps/liquidity?scope=all` (it is a
 * route of its own because its answer has another shape than the list's). The market must be in the market list (404
 * otherwise, before any key exists); no request starts a book read, a query or an upstream call.
 */
router.get(
  '/liquidity/market',
  marketRateLimiter,
  validateGetRequest(perpsLiquidityMarketGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { market, sort } = perpsLiquidityMarketQuerySchema.parse(req.query);
      const result = await liquidity.getMarket(market, sort);
      if (result.kind === 'ok') {
        sendWithEtag(req, res, result.answer);
      } else if (result.kind === 'unknown') {
        res.status(404).json({ success: false, error: 'Unknown market', code: 'PERPS_MARKET_UNKNOWN' });
      } else {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Perps liquidity not available yet', code: 'PERPS_LIQUIDITY_UNAVAILABLE' });
      }
    } catch (error) {
      logDeduplicator.error('Perps liquidity: a market row could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_LIQUIDITY_MARKET_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The hourly depth, spread and order cost of one market (`market=<id>`) over 24, 168 or 720 hours, as parallel
 * arrays with the gaps and what the table covers. The market must be in the market list (404 otherwise, before any
 * cache key or query exists); a series is a shared copy read again at most once per TTL, one read at a time per key
 * and two at once in all. 503 when no copy is kept and no slot is free.
 */
router.get(
  '/liquidity/history',
  marketRateLimiter,
  validateGetRequest(perpsLiquidityHistoryGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { market, hours } = perpsLiquidityHistoryQuerySchema.parse(req.query);
      const result = await liquidityHistory.get(market, hours);
      if (result.kind === 'ok') {
        sendWithEtag(req, res, result.answer);
      } else if (result.kind === 'unknown') {
        res.status(404).json({ success: false, error: 'Unknown market', code: 'PERPS_MARKET_UNKNOWN' });
      } else {
        res.setHeader('Retry-After', result.kind === 'warming' ? '5' : '2');
        res.status(503).json({ success: false, error: 'Perps liquidity history not available now', code: 'PERPS_LIQUIDITY_HISTORY_UNAVAILABLE' });
      }
    } catch (error) {
      logDeduplicator.error('Perps liquidity: a history could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_LIQUIDITY_HISTORY_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Positioning tab: what the cohort of the best traders (the top 50 by volume and by result of the day, 80 at
 * most) holds on each coin, with the share of the market's open interest, who they are and how the book moved
 * over 24 h, 7 d or 30 d. The book is the copy the positioning loop keeps in Redis (`positioning:aggregate:last`,
 * `positioning:members`), the history is read from our own hourly tables: no request starts an upstream call or
 * builds a snapshot. 200 with the blocks that have data (`stale` or `unavailable` for the others), 503 only when
 * neither the book nor a stored hour exists (a first start) or the page is switched off.
 */
router.get(
  '/positioning',
  marketRateLimiter,
  validateGetRequest(perpsPositioningGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { hours } = perpsPositioningQuerySchema.parse(req.query);
      const answer = await positioning.get(hours);
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Perps positioning not available yet', code: 'PERPS_POSITIONING_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Perps positioning: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_POSITIONING_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The Order flow tab: TWAP orders by status and the flow of the finished ones (24 h), the running orders valued at
 * the mid, the large trades of the last hour or day (the ring the live fills feed fills: $100,000, $500,000 and
 * $1,000,000 classes, taker side and liquidations where known), the completed-trades summary and the daily result
 * of the last 10 days. Everything is read from this process or from Redis: no request starts an upstream call or
 * reads a database. 200 with the blocks that have data (`stale`, `partial` or `unavailable` for the others),
 * 503 only when no block has any (a first start) or the tab is switched off; 400 for a window other than 1h or 24h.
 */
router.get(
  '/order-flow',
  marketRateLimiter,
  validateGetRequest(perpsOrderFlowGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { window } = perpsOrderFlowQuerySchema.parse(req.query);
      const answer = await orderFlow.get(window);
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'Perps order flow not available yet', code: 'PERPS_ORDER_FLOW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('Perps order flow: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_ORDER_FLOW_ERROR' });
    }
  }) as RequestHandler
);

/**
 * One coin's positioning of the cohort by the hour (long and short notional, wallets on each side) over 24 h, 7 d
 * or 30 d. The market must be in the market list (404 otherwise, before any key or query exists); a HIP-3
 * market answers 200 with an `unavailable` series (the cohort is read on native perpetuals only). Hours with
 * fewer than three wallets on the coin are not stored and show as gaps.
 */
router.get(
  '/positioning/coin',
  marketRateLimiter,
  validateGetRequest(perpsPositioningCoinGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { market, hours } = perpsPositioningCoinQuerySchema.parse(req.query);
      const result = await positioning.getCoin(market, hours);
      if (result.kind === 'ok') {
        sendWithEtag(req, res, result.answer);
      } else if (result.kind === 'unknown') {
        res.status(404).json({ success: false, error: 'Unknown market', code: 'PERPS_MARKET_UNKNOWN' });
      } else {
        res.setHeader('Retry-After', result.kind === 'warming' ? '5' : '2');
        res.status(503).json({ success: false, error: 'Perps positioning history not available now', code: 'PERPS_POSITIONING_COIN_UNAVAILABLE' });
      }
    } catch (error) {
      logDeduplicator.error('Perps positioning: a coin history could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_POSITIONING_COIN_ERROR' });
    }
  }) as RequestHandler
);

/**
 * What the cohort of the best traders holds on ONE coin now (`market=<id>`): the coin's row of `GET /perps/positioning`
 * (long, short, net and gross notional, long share, counts, share of the market's open interest) with its rank by
 * gross exposure among the coins held and the cohort's size, for a page about one market that must not download the
 * 177 coins. Same copy and same builder as the page's `coins` block. The market must be in the market list (404
 * otherwise); a HIP-3 market answers 200 with an `unavailable` block (`POSITIONING_COIN_NOT_COVERED`: native only); a
 * native coin the cohort holds nothing on has `row: null`. No request reads the table or starts an upstream call.
 */
router.get(
  '/positioning/market',
  marketRateLimiter,
  validateGetRequest(perpsPositioningMarketGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { market } = perpsPositioningMarketQuerySchema.parse(req.query);
      const result = await positioning.getMarket(market);
      if (result.kind === 'ok') {
        sendWithEtag(req, res, result.answer);
      } else if (result.kind === 'unknown') {
        res.status(404).json({ success: false, error: 'Unknown market', code: 'PERPS_MARKET_UNKNOWN' });
      } else {
        res.setHeader('Retry-After', result.kind === 'warming' ? '5' : '2');
        res.status(503).json({ success: false, error: 'Perps positioning not available now', code: 'PERPS_POSITIONING_MARKET_UNAVAILABLE' });
      }
    } catch (error) {
      logDeduplicator.error('Perps positioning: a market row could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_POSITIONING_MARKET_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The provider's ranking of traders over 7 d, 30 d or all time by result or by volume (100 rows), tagged with
 * whether each is in the cohort. A scheduler view computed only while someone asks: the first request starts it
 * and gets a 503 with `Retry-After`; it shares the cached read of the `/indexer/users/leaderboard` route.
 */
router.get(
  '/positioning/leaderboard',
  marketRateLimiter,
  validateGetRequest(perpsPositioningLeaderboardGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { window, by } = perpsPositioningLeaderboardQuerySchema.parse(req.query);
      const result = await positioningRankings.get(window, by);
      if (result.kind === 'ok') {
        sendWithEtag(req, res, result.answer);
        return;
      }
      res.setHeader('Retry-After', '5');
      res.status(503).json({ success: false, error: 'Perps positioning leaderboard not available yet', code: 'PERPS_POSITIONING_LEADERBOARD_UNAVAILABLE' });
    } catch (error) {
      logDeduplicator.error('Perps positioning: a leaderboard could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_POSITIONING_LEADERBOARD_ERROR' });
    }
  }) as RequestHandler
);

/** The HIP-3 traders' ranking (top 50 by volume), tagged like the other one; same scheduler behaviour, its own switch. */
router.get(
  '/positioning/hip3-leaderboard',
  marketRateLimiter,
  validateGetRequest(perpsPositioningHip3LeaderboardGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const result = await positioningRankings.getHip3();
      if (result.kind === 'ok') {
        sendWithEtag(req, res, result.answer);
        return;
      }
      res.setHeader('Retry-After', '5');
      res.status(503).json({ success: false, error: 'Perps positioning HIP-3 leaderboard not available yet', code: 'PERPS_POSITIONING_HIP3_LEADERBOARD_UNAVAILABLE' });
    } catch (error) {
      logDeduplicator.error('Perps positioning: the HIP-3 leaderboard could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_POSITIONING_HIP3_LEADERBOARD_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The market page's "now": one market's row and rank, its large trades of a window (`window=1h|24h`), its TWAPs, its
 * closed-trades summary and the journal of its changes, in blocks of their own. `:id` is a market of the market list
 * (a HIP-3 id has a colon, `xyz:SP500`, and may be sent as `xyz%3ASP500`); anything else is a 404 before any key or
 * fold exists. The history lines of the page are other routes (`/price/history`, `/funding/history`, `/oi/history`,
 * `/liquidity/history`, `/liquidations/market`, `/positioning/coin`). 503 when the page is switched off, the market
 * list is not there yet, or no block has anything.
 */
router.get(
  '/market/:id',
  marketRateLimiter,
  validateGetRequest(perpsMarketGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { id } = perpsMarketParamsSchema.parse(req.params);
      const { window } = perpsMarketQuerySchema.parse(req.query);
      const result = await marketPage.get(id, window);
      if (result.kind === 'ok') {
        sendWithEtag(req, res, result.answer);
      } else if (result.kind === 'unknown') {
        res.status(404).json({ success: false, error: 'Unknown market', code: 'PERPS_MARKET_UNKNOWN' });
      } else {
        res.setHeader('Retry-After', result.kind === 'warming' ? '5' : '2');
        res.status(503).json({ success: false, error: 'Perps market page not available now', code: 'PERPS_MARKET_UNAVAILABLE' });
      }
    } catch (error) {
      logDeduplicator.error('Perps market page: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_MARKET_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The hourly mark price of one market (`market=<id>`) over 24, 168 or 720 hours, as parallel arrays with the gaps and
 * what the table covers (our own samples of the price at the end of each hour, not candles). The market must be in
 * the market list (404 otherwise, before any cache key or query exists); a line is a shared copy read again at most
 * once per TTL, one read at a time per key and two at once in all. 503 when no copy is kept and no slot is free.
 */
router.get(
  '/price/history',
  marketRateLimiter,
  validateGetRequest(perpsPriceHistoryGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { market, hours } = perpsPriceHistoryQuerySchema.parse(req.query);
      const result = await priceHistory.get(market, hours);
      if (result.kind === 'ok') {
        sendWithEtag(req, res, result.answer);
      } else if (result.kind === 'unknown') {
        res.status(404).json({ success: false, error: 'Unknown market', code: 'PERPS_MARKET_UNKNOWN' });
      } else {
        res.setHeader('Retry-After', result.kind === 'warming' ? '5' : '2');
        res.status(503).json({ success: false, error: 'Perps price history not available now', code: 'PERPS_PRICE_HISTORY_UNAVAILABLE' });
      }
    } catch (error) {
      logDeduplicator.error('Perps market page: a price line could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_PRICE_HISTORY_ERROR' });
    }
  }) as RequestHandler
);

/** Always 200 once Redis answers: with the switch off, or nothing read yet, each block says so (`src/contracts/perps/stop-book.ts`). */
router.get(
  '/stop-book',
  marketRateLimiter,
  validateGetRequest(perpsStopBookGetSchema),
  (async (req: Request, res: Response) => {
    try {
      sendWithEtag(req, res, await PerpsStopBookService.getInstance().answer());
    } catch (error) {
      logDeduplicator.error('Perps stop book: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'PERPS_STOP_BOOK_ERROR' });
    }
  }) as RequestHandler
);

export default router;
