import express from 'express';
import { logDeduplicator } from './utils/logDeduplicator';
import { RejectionGuard } from './utils/rejectionGuard';
import 'dotenv/config';
import { createServer } from 'http';
import { sanitizeInput } from './middleware/validation';
import { requestIdMiddleware } from './middleware/requestId.middleware';
import { corsMiddleware, previewReadOnly } from './middleware/cors.middleware';
import { securityHeaders } from './middleware/security.middleware';
import { errorHandler, notFoundHandler } from './middleware/error.middleware';
import { compressionMiddleware } from './middleware/compression.middleware';
import { jsonBodyParser, urlencodedBodyParser } from './middleware/bodyParsers.middleware';
import { requestBodyBudget } from './middleware/bodyBudget.middleware';

import { ClientInitializerService } from './core/client.initializer.service';
import { startPoolMonitor } from './core/poolRegistry';
import { prisma } from './core/prisma.service';
import { PrismaHistoricalService } from './core/prisma.historical.service';
// Eagerly instantiate Content/Telegram Prisma singletons so connection errors
// surface at boot rather than at the first request.
import { PrismaContentService } from './core/prisma.content.service';
import { PrismaTelegramService } from './core/prisma.telegram.service';
import { FileCleanupService } from './utils/fileCleanup';
import { InternalWebSocketServer } from './websocket';
import { redisService } from './core/redis.service';
import { flushLogs } from './utils/logger';

import authRoutes from './routes/auth/auth.routes';
import userAuthRoutes from './routes/auth/user.auth.routes';

import marketSpotRoutes from './routes/spot/marketSpot.routes';
import marketPerpRoutes from './routes/perp/marketPerp.routes';
import perpsRoutes from './routes/perps/perps.routes';
import hip3Routes from './routes/hip3/hip3.routes';
import hip4Routes from './routes/hip4/hip4.routes';
import tradersRoutes from './routes/traders/traders.routes';
import builderCodesRoutes from './routes/builder-codes/builder-codes.routes';
import projectsRoutes from './routes/projects/projects.routes';
import hypeRoutes from './routes/hype/hype.routes';
import stableRoutes from './routes/stable/stable.routes';
import datRoutes from './routes/dat/dat.routes';
import spotRoutes from './routes/spot/spot.routes';
import revenueRoutes from './routes/revenue/revenue.routes';
import priorityFeesRoutes from './routes/priorityFees/priorityFees.routes';
import priorityFeesOverviewRoutes from './routes/priorityFees/priorityFeesOverview.routes';
import globalSpotStatsRoutes from './routes/spot/spotStats.routes';
import stablecoinsRoutes from './routes/spot/stablecoins.routes';
import globalPerpStatsRoutes from './routes/perp/perpStats.routes';
import metricsRoutes from './routes/metrics/metrics.routes';
import auctionRoutes from './routes/spot/auction.routes';
import explorerRoutes from './routes/explorer/explorer.routes';
import tokenHoldersRoutes from './routes/spot/tokenHolders.routes';
import tokenDetailsRoutes from './routes/spot/tokenDetails.routes';
import twapRoutes from './routes/twap/twap.routes';
import vaultsRoutes from './routes/vault/vaults.routes';
import vaultsPagesRoutes from './routes/vaults/vaults-pages.routes';
import feesRoutes from './routes/fees/fees.routes';

import walletRoutes from './routes/wallet/wallet.routes';
import projectRoutes from './routes/project/project.routes';
import categoryRoutes from './routes/project/category.routes';
import projectCsvRoutes from './routes/project/csv-upload.routes';
import educationalRoutes from './routes/educational';
import readListRoutes from './routes/readlist';
import walletListRoutes from './routes/walletlist';
import linkPreviewRoutes from './routes/linkPreview/linkPreview.routes';
import publicGoodRoutes from './routes/publicgood';

import validatorRoutes from './routes/staking/validator.routes';
import validatorsPagesRoutes from './routes/validators/validators.routes';
import trendingValidatorRoutes from './routes/staking/trendingValidator.routes';
import validationRoutes from './routes/staking/validation.routes';
import unstakingRoutes from './routes/staking/unstaking.routes';
import stakedHoldersRoutes from './routes/staking/stakedHolders.routes';
import dashboardGlobalStatsRoutes from './routes/globalStats.routes';
import leaderboardRoutes from './routes/leaderboard/leaderboard.routes';
import xpRoutes from './routes/xp/xp.routes';

import telegramRoutes from './routes/telegram';

import namesRoutes from './routes/names/names.routes';
import perksRoutes from './routes/perks/perks.routes';
import alertRulesRoutes from './routes/alerts/alert-rules.routes';
import healthRoutes from './routes/health.routes';
import liquidationsRoutes from './routes/liquidations/liquidations.routes';
import topTradersRoutes from './routes/toptraders/toptraders.routes';
import activeUsersRoutes from './routes/activeusers/activeusers.routes';
import buildersRoutes from './routes/builders/builders.routes';
import indexerRoutes from './routes/indexer';
import elysiumAnalyticsRoutes from './routes/elysium/elysium-analytics.routes';
import elysiumRpcRoutes from './routes/elysium/elysium-rpc.routes';
import defillamaRoutes from './routes/defillama/defillama.routes';
import hyperfolioRoutes from './routes/hyperfolio/hyperfolio.routes';
import exportRoutes from './routes/export/export.routes';
import callersRoutes from './routes/admin/callers.routes';
import { answeringRequestMiddleware } from './utils/answering-request';
import { callerMeterMiddleware } from './middleware/callerMeter.middleware';
import { callerMeter } from './utils/caller-meter';
import portfolioMarginRoutes from './routes/portfolio-margin/portfolio-margin.routes';
import portfolioMarginV2Routes from './routes/portfolio-margin/pm.v2.routes';

const app = express();
const server = createServer(app);
let isShuttingDown = false;
let forceExitTimer: NodeJS.Timeout | null = null;

// A rejection storm (more than this many unhandled rejections in the window)
// restarts the process; isolated rejections are logged and tolerated.
const UNHANDLED_REJECTION_MAX_PER_WINDOW = 25;
const UNHANDLED_REJECTION_WINDOW_MS = 60_000;

// Désactiver l'en-tête X-Powered-By pour des raisons de sécurité
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Compression gzip des réponses (réduit la bande passante de 60-80%), hors SSE
app.use(compressionMiddleware);

// Ajouter Request ID pour traçabilité (doit être en premier)
app.use(requestIdMiddleware);

// Counts who calls which route (front, bot, unknown...). It only counts: see caller-meter.ts.
app.use(callerMeterMiddleware);

// Log non-2xx responses (the app otherwise only logs incoming requests) so 4xx/5xx
// can be attributed to a route. Deduped: identical method+path+status collapse with a count.
app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
  res.on('finish', () => {
    if (res.statusCode >= 400) {
      void logDeduplicator.warn(`Non-2xx response: ${req.method} ${req.path} ${res.statusCode}`);
    }
  });
  next();
});

// Who may call from a browser: our pages, and the front's preview deployments to read
// (see cors.middleware.ts).
app.use(corsMiddleware);

// Ajouter les en-têtes de sécurité
app.use(securityHeaders);
app.use(previewReadOnly);

// Bodies are counted per client before they are parsed: the parsers and the
// sanitizer run ahead of every route limiter (see bodyBudget.middleware.ts).
app.use(requestBodyBudget);

// Parser le body avant la sanitization (limits and the refusal of compressed
// bodies: see bodyParsers.middleware.ts).
app.use(jsonBodyParser);
app.use(urlencodedBodyParser);

// Appliquer la sanitization globalement
app.use(sanitizeInput);

// After the parsers, which may lose the async context: a read made while someone waits is given up sooner.
app.use(answeringRequestMiddleware);

// Note: File uploads now use Cloudflare R2 directly (no local /uploads folder)
// Legacy /uploads endpoints removed as all images are stored in R2

// Routes Pages
app.use('/auth', authRoutes);
app.use('/user', userAuthRoutes);
app.use('/market/spot', marketSpotRoutes);
app.use('/market/perp', marketPerpRoutes);
app.use('/perps', perpsRoutes);
app.use('/hip3', hip3Routes);
app.use('/hip4', hip4Routes);
app.use('/priority-fees', priorityFeesOverviewRoutes);
app.use('/traders', tradersRoutes);
app.use('/builder-codes', builderCodesRoutes);
app.use('/projects', projectsRoutes);
app.use('/hype', hypeRoutes);
app.use('/stablecoins', stableRoutes);
app.use('/dat', datRoutes);
app.use('/spot', spotRoutes);
app.use('/market/auction', auctionRoutes);
app.use('/explorer', explorerRoutes);
app.use('/market/holders', tokenHoldersRoutes);
app.use('/market/token-details', tokenDetailsRoutes);
app.use('/market/twap', twapRoutes);
app.use('/market/vaults', vaultsRoutes);
app.use('/vaults', vaultsPagesRoutes);
app.use('/market/fees', feesRoutes);
app.use('/market/revenue', revenueRoutes);
app.use('/market/priority-fees', priorityFeesRoutes);
app.use('/market/portfolio-margin', portfolioMarginRoutes);
app.use('/portfolio-margin', portfolioMarginV2Routes);
app.use('/wallet', walletRoutes);
app.use('/project', projectRoutes);
app.use('/project/csv', projectCsvRoutes);
app.use('/category', categoryRoutes);
app.use('/educational', educationalRoutes);
app.use('/readlists', readListRoutes);
app.use('/walletlists', walletListRoutes);
app.use('/alerts', alertRulesRoutes);
app.use('/names', namesRoutes);
app.use('/perks', perksRoutes);
app.use('/link-preview', linkPreviewRoutes);
app.use('/publicgoods', publicGoodRoutes);
app.use('/staking/validators', validatorRoutes);
app.use('/validators', validatorsPagesRoutes);
app.use('/staking/validators/trending', trendingValidatorRoutes);
app.use('/staking/validations', validationRoutes);
app.use('/staking/unstaking-queue', unstakingRoutes);
app.use('/staking/holders', stakedHoldersRoutes);
app.use('/home/globalstats', dashboardGlobalStatsRoutes);
app.use('/market/spot/globalstats', globalSpotStatsRoutes);
app.use('/market/stablecoins', stablecoinsRoutes);
app.use('/market/perp/globalstats', globalPerpStatsRoutes);
app.use('/market/metrics', metricsRoutes);
app.use('/leaderboard', leaderboardRoutes);
app.use('/xp', xpRoutes);
app.use('/telegram', telegramRoutes);
app.use('/api/health', healthRoutes);
app.use('/liquidations', liquidationsRoutes);
app.use('/top-traders', topTradersRoutes);
app.use('/active-users', activeUsersRoutes);
app.use('/builders', buildersRoutes);
app.use('/indexer', indexerRoutes);
app.use('/elysium/analytics', elysiumAnalyticsRoutes);
app.use('/elysium/rpc', elysiumRpcRoutes);
app.use('/defillama', defillamaRoutes);
app.use('/hyperfolio', hyperfolioRoutes);
app.use('/export', exportRoutes);
app.use('/admin/callers', callersRoutes);
app.use(notFoundHandler);
app.use(errorHandler);

const PORT = process.env.PORT || 3002;

const clientInitializer = ClientInitializerService.getInstance();
const wsServer = InternalWebSocketServer.getInstance();
wsServer.initialize(server);
void logDeduplicator.info('WebSocket Server initialized on /ws');

async function bootstrapApplication(): Promise<void> {
  try {
    await logDeduplicator.info('Starting asynchronous application bootstrap...');
    await clientInitializer.initialize();

    const fileCleanupService = FileCleanupService.getInstance();
    fileCleanupService.startAutoCleanup();

    // Periodically log each DB pool's saturation so the next "Connection terminated"
    // incident shows which database ran out of connections.
    startPoolMonitor();

    await logDeduplicator.info('Application bootstrap completed successfully');
  } catch (error) {
    await logDeduplicator.error('Failed to initialize clients:', { error: error instanceof Error ? error.message : String(error) });
    await gracefulShutdown('BOOT_FAILURE', 1);
  }
}

async function gracefulShutdown(signal: string, exitCode = 0): Promise<void> {
  if (isShuttingDown) {
    return;
  }

  isShuttingDown = true;
  await logDeduplicator.info(`Received ${signal}. Performing graceful shutdown...`);

  // 1. Stop accepting new connections
  server.close(async () => {
    await logDeduplicator.info('HTTP server closed');
  });

  try {
    // 2. Shutdown WebSocket Server
    InternalWebSocketServer.getInstance().shutdown();

    // 3. Stop all polling, flush ingestion buffer, shutdown SSE connections
    await clientInitializer.stopAllPolling();

    // The last minute of the caller counts (it writes to Redis: before step 5).
    await callerMeter.flush();

    // 4. Disconnect databases
    await prisma.$disconnect();
    await PrismaHistoricalService.disconnect();
    await PrismaContentService.disconnect();
    await PrismaTelegramService.disconnect();

    // 5. Disconnect Redis
    await redisService.disconnect();

    await logDeduplicator.info('Graceful shutdown complete');
  } catch (error) {
    await logDeduplicator.error('Graceful shutdown failed', {
      signal,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    exitCode = 1;
  } finally {
    if (forceExitTimer) {
      clearTimeout(forceExitTimer);
      forceExitTimer = null;
    }
    await flushLogs();
    process.exit(exitCode);
  }
}

// Force exit after 30s if graceful shutdown hangs
function forceExit(signal: string): void {
  if (forceExitTimer) {
    return;
  }

  forceExitTimer = setTimeout(() => {
    void logDeduplicator.error(`Forced exit after ${signal} - shutdown took too long`);
    process.exit(1);
  }, 30000).unref();
}

server.on('error', (error) => {
  void logDeduplicator.error('HTTP server error', {
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
});

server.listen(PORT, () => {
  void logDeduplicator.info(`Server is running on port ${PORT}`);
  // Lets a deploy be checked from the logs: the pinned Node version and the mode the image really runs in.
  void logDeduplicator.info(`Runtime: node ${process.version}, NODE_ENV=${process.env.NODE_ENV ?? 'unset'}`);
  void logDeduplicator.info(`WebSocket available at ws://localhost:${PORT}/ws`);
  void bootstrapApplication();
});

process.on('SIGINT', () => {
  forceExit('SIGINT');
  void gracefulShutdown('SIGINT');
});

process.on('SIGTERM', () => {
  forceExit('SIGTERM');
  void gracefulShutdown('SIGTERM');
});

// A single stray promise rejection must not take the whole process down: on one
// instance that turns any reliably-reachable rejection into a one-request
// outage (a DoS). Log it and keep serving; only a sustained storm, which points
// to a corrupted or looping state, restarts. An uncaughtException still exits
// below (Node guidance: the process may be in an undefined state).
const rejectionStorm = new RejectionGuard(UNHANDLED_REJECTION_MAX_PER_WINDOW, UNHANDLED_REJECTION_WINDOW_MS);
process.on('unhandledRejection', (reason) => {
  void logDeduplicator.error('Unhandled promise rejection', {
    reason: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
  if (rejectionStorm.record(Date.now())) {
    void logDeduplicator.error('Unhandled rejection storm, restarting', {
      threshold: UNHANDLED_REJECTION_MAX_PER_WINDOW,
      windowMs: UNHANDLED_REJECTION_WINDOW_MS,
    });
    forceExit('UNHANDLED_REJECTION_STORM');
    void gracefulShutdown('UNHANDLED_REJECTION_STORM', 1);
  }
});

process.on('uncaughtException', (error) => {
  void logDeduplicator.error('Uncaught exception', {
    error: error.message,
    stack: error.stack,
  });
  forceExit('UNCAUGHT_EXCEPTION');
  void gracefulShutdown('UNCAUGHT_EXCEPTION', 1);
});

export default app;