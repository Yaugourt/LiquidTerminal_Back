import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { marketRateLimiter } from '../../middleware/apiRateLimiter';
import { validateGetRequest } from '../../middleware/validation/validation.middleware';
import { hip3AuctionsGetSchema, hip3AuctionsQuerySchema, hip3DexGetSchema, hip3DexHistoryGetSchema, hip3DexParamsSchema, hip3DexsGetSchema, hip3EventsGetSchema, hip3EventsQuerySchema, hip3HistoryGetSchema, hip3HistoryQuerySchema, hip3OverviewGetSchema, hip3RecordGetSchema, hip3RegistrationsGetSchema, hip3RegistrationsQuerySchema, hip3ShareGetSchema } from '../../schemas/hip3.schema';
import { Hip3AuctionAnswerService } from '../../services/hip3/hip3.auction.answer.service';
import { Hip3DexAnswerService } from '../../services/hip3/hip3.dex.answer.service';
import { Hip3DexsService } from '../../services/hip3/hip3.dexs.service';
import { Hip3EventsAnswerService } from '../../services/hip3/hip3.events.answer.service';
import { Hip3HistoryAnswerService, type Hip3HistoryOutcome } from '../../services/hip3/hip3.history.answer.service';
import { NewMarketVolumeService } from '../../services/hip3/hip3.new-market-volume.service';
import { OffHoursService } from '../../services/hip3/hip3.off-hours.service';
import { Hip3OverviewService } from '../../services/hip3/hip3.overview.service';
import { Hip3RegistrationsAnswerService } from '../../services/hip3/hip3.registrations.answer.service';
import { Hip3ShareService } from '../../services/hip3/hip3.share.service';
import { hip3Enabled } from '../../services/hip3/hip3.switches';
import { Hip3TradersAnswerService } from '../../services/hip3/hip3.traders.answer.service';
import type { SerializedAnswer } from '../../services/perps/perps.markets';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { sendWithEtag } from '../../utils/sendWithEtag';

const router = Router();
const overview = Hip3OverviewService.getInstance();
const registrations = Hip3RegistrationsAnswerService.getInstance();
const auctions = Hip3AuctionAnswerService.getInstance();
const dexs = Hip3DexsService.getInstance();
const dexPage = Hip3DexAnswerService.getInstance();
const history = Hip3HistoryAnswerService.getInstance();
const traders = Hip3TradersAnswerService.getInstance();
const events = Hip3EventsAnswerService.getInstance();
const share = Hip3ShareService.getInstance();

/** `HIP3_ENABLED=false`: every route of the section answers 503 before anything is read. */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (hip3Enabled()) {
    next();
    return;
  }
  res.status(503).json({ success: false, error: 'HIP-3 is switched off', code: 'HIP3_DISABLED' });
});

/**
 * The figures of the HIP-3 Overview, one block per panel, made from the Perpetuals market snapshot and the copies
 * beside it (the caps, the shared `allPerpMetas` copy, the spot token names): no request starts an upstream call,
 * a query or a read of Hyperliquid. 200 as soon as one block has data (a block that has none says so:
 * `status: 'unavailable'`, with its reason), 503 with `Retry-After` when no block has.
 */
router.get(
  '/overview',
  marketRateLimiter,
  validateGetRequest(hip3OverviewGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await overview.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-3 overview not available yet', code: 'HIP3_OVERVIEW_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('HIP-3 overview: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_OVERVIEW_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The attempts to register a market on a HIP-3 DEX, newest first, one page of 50: `status` (`ok`, `failed`, `all`),
 * `dex` (a code of the registry, or `none` for the attempts that name no DEX), `window` (`30d`, `90d`, `all`, ending
 * at the digest's read time) and `page`. Filters slice the digest the registrations loop keeps; no request reads
 * the feed or starts any upstream call. An unknown DEX is a 404, a digest not read yet a 503 with `Retry-After`.
 */
router.get(
  '/registrations',
  marketRateLimiter,
  validateGetRequest(hip3RegistrationsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const query = hip3RegistrationsQuerySchema.parse(req.query);
      const outcome = await registrations.get({ status: query.status, dex: query.dex ?? null, window: query.window, page: query.page });
      if (outcome.kind === 'unknown_dex') {
        res.status(404).json({ success: false, error: 'Unknown DEX', code: 'HIP3_DEX_UNKNOWN' });
        return;
      }
      if (outcome.kind === 'no_copy') {
        res.setHeader('Retry-After', '30');
        res.status(503).json({ success: false, error: 'HIP-3 registrations not available yet', code: 'HIP3_REGISTRATIONS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-3 registrations: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_REGISTRATIONS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The deploy auction: the one in progress (its price at Hyperliquid's last read, its slot, how it stands), the past
 * ones (`history`: 20, 50 or 100 newest slots), and the registrations of the `window` by DEX and by cause. Made from
 * the copies the auction loop and the registrations loop keep: no request starts a call to Hyperliquid or the data
 * indexer, whatever its parameters. 200 as soon as one block has data, 503 with `Retry-After` when none has.
 */
router.get(
  '/auctions',
  marketRateLimiter,
  validateGetRequest(hip3AuctionsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const query = hip3AuctionsQuerySchema.parse(req.query);
      const outcome = await auctions.get({ window: query.window, history: query.history });
      if (outcome.kind === 'no_copy') {
        res.setHeader('Retry-After', '30');
        res.status(503).json({ success: false, error: 'HIP-3 auctions not available yet', code: 'HIP3_AUCTIONS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-3 auctions: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_AUCTIONS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The DEXs tab: every DEX of the registry, active or halted, with its volume, open interest, cap, growth mode, fee
 * scale, roles, stake and registrations; the growth-mode split, the addresses that serve several DEX and the stake of
 * each deployer. Made from the Perpetuals market snapshot and the copies the loops keep (the registry, the caps with
 * their roles, the ceilings, the registrations): no request starts an upstream call. 200 as soon as one block has data
 * (a block that has none says so, with its reason), 503 with `Retry-After` when none has.
 */
router.get(
  '/dexs',
  marketRateLimiter,
  validateGetRequest(hip3DexsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const answer = await dexs.get();
      if (!answer) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-3 DEXs not available yet', code: 'HIP3_DEXS_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, answer);
    } catch (error) {
      logDeduplicator.error('HIP-3 DEXs: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_DEXS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The page of one DEX (`:dex` is a code of the registry, case does not matter): identity, ribbon, caps, markets,
 * oracle gap, settings and roles. An unknown code is a 404 (`HIP3_DEX_UNKNOWN`) decided before anything else is read; a
 * halted DEX answers 200. Same inputs as the tab, no upstream call. 503 with `Retry-After` when nothing can be built yet.
 */
router.get(
  '/dexs/:dex',
  marketRateLimiter,
  validateGetRequest(hip3DexGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { dex } = hip3DexParamsSchema.parse(req.params);
      const outcome = await dexPage.get(dex);
      if (outcome.kind === 'unknown_dex') {
        res.status(404).json({ success: false, error: 'Unknown DEX', code: 'HIP3_DEX_UNKNOWN' });
        return;
      }
      if (outcome.kind === 'unavailable') {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-3 DEX not available yet', code: 'HIP3_DEX_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-3 DEX: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_DEX_ERROR' });
    }
  }) as RequestHandler
);

/**
 * HIP-3 against all perpetuals, one point per complete UTC day, and the volume of the last five weeks by category: two
 * blocks from one read of our own hourly table, kept shared for 15 minutes. No parameter, so one read and one copy
 * exist whatever is asked; no upstream call. 503 `HIP3_HISTORY_DISABLED` when the history is switched off, 503
 * `HIP3_SHARE_UNAVAILABLE` with `Retry-After` when there is no copy and the table cannot be read now.
 */
router.get(
  '/share',
  marketRateLimiter,
  validateGetRequest(hip3ShareGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const outcome = await share.get();
      if (outcome.kind === 'disabled') {
        res.status(503).json({ success: false, error: 'The HIP-3 history is switched off', code: 'HIP3_HISTORY_DISABLED' });
        return;
      }
      if (outcome.kind === 'unavailable') {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ success: false, error: 'HIP-3 share not available yet', code: 'HIP3_SHARE_UNAVAILABLE' });
        return;
      }
      sendWithEtag(req, res, outcome.answer);
    } catch (error) {
      logDeduplicator.error('HIP-3 share: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_SHARE_ERROR' });
    }
  }) as RequestHandler
);

/**
 * Answers a history route from its outcome. The history is switched off: 503 `HIP3_HISTORY_DISABLED`. The view has no value
 * yet (the first look at it starts its computation): 503 `HIP3_HISTORY_WARMING` with `Retry-After`, the next look has it.
 * No snapshot to name a DEX from: 503 `HIP3_HISTORY_UNAVAILABLE`. A code the registry does not know: 404.
 */
function sendHistory(req: Request, res: Response, outcome: Hip3HistoryOutcome): void {
  switch (outcome.kind) {
    case 'ok':
      sendWithEtag(req, res, outcome.answer);
      return;
    case 'unknown_dex':
      res.status(404).json({ success: false, error: 'Unknown DEX', code: 'HIP3_DEX_UNKNOWN' });
      return;
    case 'disabled':
      res.status(503).json({ success: false, error: 'The HIP-3 history is switched off', code: 'HIP3_HISTORY_DISABLED' });
      return;
    case 'no_copy':
      res.setHeader('Retry-After', '5');
      res.status(503).json({ success: false, error: 'HIP-3 history is being computed', code: 'HIP3_HISTORY_WARMING' });
      return;
    case 'unavailable':
      res.setHeader('Retry-After', '5');
      res.status(503).json({ success: false, error: 'HIP-3 history not available yet', code: 'HIP3_HISTORY_UNAVAILABLE' });
  }
}

/**
 * The daily volume and open interest of the section and of each DEX over `range` (`7d`, `30d` by default, `90d` or
 * `all`), read from our own hourly table through one view of the scheduler per range: no request starts a query or an
 * upstream call, whatever its parameters. A day is read at the last hour of it (see `src/contracts/hip3/history.ts`).
 */
router.get(
  '/history',
  marketRateLimiter,
  validateGetRequest(hip3HistoryGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { range } = hip3HistoryQuerySchema.parse(req.query);
      sendHistory(req, res, await history.getSection(range));
    } catch (error) {
      logDeduplicator.error('HIP-3 history: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_HISTORY_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The same history for one DEX (`:dex` is a code of the registry, case does not matter): a slice of the section's view,
 * so it adds no view and no query. An unknown code is a 404 decided before the view is looked at; a halted DEX with no
 * row in the range answers 200 with an empty series and its reason.
 */
router.get(
  '/dexs/:dex/history',
  marketRateLimiter,
  validateGetRequest(hip3DexHistoryGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { dex } = hip3DexParamsSchema.parse(req.params);
      const { range } = hip3HistoryQuerySchema.parse(req.query);
      sendHistory(req, res, await history.getDex(dex, range));
    } catch (error) {
      logDeduplicator.error('HIP-3 DEX history: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_HISTORY_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The ten top traders of one DEX (`:dex` is a code of the registry, case does not matter), by volume, as the data
 * indexer ranks them over a rolling window it does not size (the answer says `window: "rolling"`). Read by one scheduler
 * view per DEX, hourly while the DEX's page is watched and never otherwise: no request starts a call to the data
 * indexer. An unknown code is a 404 decided before anything else is read; a halted DEX has a ranking too; the zero
 * address is a row flagged `zeroAddress`. 503 `HIP3_TRADERS_WARMING` with `Retry-After` while the view has no value yet;
 * with `HIP3_TRADERS_ENABLED=false` the answer is 200 with the block `unavailable` (`HIP3_TRADERS_OFF`).
 */
router.get(
  '/dexs/:dex/traders',
  marketRateLimiter,
  validateGetRequest(hip3DexGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const { dex } = hip3DexParamsSchema.parse(req.params);
      const outcome = await traders.get(dex);
      switch (outcome.kind) {
        case 'ok':
          sendWithEtag(req, res, outcome.answer);
          return;
        case 'unknown_dex':
          res.status(404).json({ success: false, error: 'Unknown DEX', code: 'HIP3_DEX_UNKNOWN' });
          return;
        case 'no_copy':
          res.setHeader('Retry-After', '5');
          res.status(503).json({ success: false, error: 'HIP-3 traders are being read', code: 'HIP3_TRADERS_WARMING' });
          return;
        case 'unavailable':
          res.setHeader('Retry-After', '5');
          res.status(503).json({ success: false, error: 'HIP-3 traders not available yet', code: 'HIP3_TRADERS_UNAVAILABLE' });
      }
    } catch (error) {
      logDeduplicator.error('HIP-3 traders: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_TRADERS_ERROR' });
    }
  }) as RequestHandler
);

/**
 * The journal of what changed in the section: a DEX listed, halted or resumed, its fee scale, growth mode, roles, cap and
 * stake, and the market changes of its HIP-3 markets, newest first, at most 50 rows. `dex` (a code of the registry, case
 * does not matter; 404 `HIP3_DEX_UNKNOWN` decided before anything else is read) and `kind` (an enumeration, 400 otherwise)
 * slice the last 300 rows of one view the scheduler computes and the tracker refreshes after each write: no request
 * reads the database or any upstream. 503 `HIP3_EVENTS_WARMING` with `Retry-After` while the view has no value yet, and
 * 503 `HIP3_EVENTS_DISABLED` with `HIP3_EVENTS_ENABLED=false`.
 */
router.get(
  '/events',
  marketRateLimiter,
  validateGetRequest(hip3EventsGetSchema),
  (async (req: Request, res: Response) => {
    try {
      const query = hip3EventsQuerySchema.parse(req.query);
      const outcome = await events.get(query);
      switch (outcome.kind) {
        case 'ok':
          sendWithEtag(req, res, outcome.answer);
          return;
        case 'unknown_dex':
          res.status(404).json({ success: false, error: 'Unknown DEX', code: 'HIP3_DEX_UNKNOWN' });
          return;
        case 'disabled':
          res.status(503).json({ success: false, error: 'The HIP-3 events journal is switched off', code: 'HIP3_EVENTS_DISABLED' });
          return;
        case 'no_copy':
          res.setHeader('Retry-After', '5');
          res.status(503).json({ success: false, error: 'HIP-3 events are being read', code: 'HIP3_EVENTS_WARMING' });
          return;
        case 'unavailable':
          res.setHeader('Retry-After', '5');
          res.status(503).json({ success: false, error: 'HIP-3 events not available yet', code: 'HIP3_EVENTS_UNAVAILABLE' });
      }
    } catch (error) {
      logDeduplicator.error('HIP-3 events: the answer could not be built', { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code: 'HIP3_EVENTS_ERROR' });
    }
  }) as RequestHandler
);

/** Both from a record a background job keeps: a request reads no upstream. Always 200, with the switch off too. */
const record = (path: string, name: string, code: string, answer: () => Promise<SerializedAnswer>): void => {
  router.get(path, marketRateLimiter, validateGetRequest(hip3RecordGetSchema), (async (req: Request, res: Response) => {
    try {
      sendWithEtag(req, res, await answer());
    } catch (error) {
      logDeduplicator.error(`HIP-3 ${name}: the answer could not be built`, { error: error instanceof Error ? error.message : String(error) });
      res.status(500).json({ success: false, error: 'Internal error', code });
    }
  }) as RequestHandler);
};

/** Contracts: `src/contracts/hip3/{off-hours,new-market-volume}.ts`. */
record('/off-hours', 'off-hours volume', 'HIP3_OFF_HOURS_ERROR', () => OffHoursService.getInstance().answer());
record('/new-market-volume', 'new market volume', 'HIP3_NEW_MARKET_VOLUME_ERROR', () => NewMarketVolumeService.getInstance().answer());

export default router;
