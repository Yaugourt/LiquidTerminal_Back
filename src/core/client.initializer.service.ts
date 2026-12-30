import { HyperliquidSpotClient } from '../clients/hyperliquid/spot/spot.assetcontext.client';
import { SpotBridgeReserveService } from '../services/spot/bridgeReserve.service';
import { TokenDetailsService } from '../services/spot/tokenDetails.service';
import { HyperliquidPerpClient } from '../clients/hyperliquid/perp/perp.assetcontext.client';
import { HyperliquidSpotDeployClient } from '../clients/hyperliquid/spot/spot.deploy.client';
import { ValidatorClient } from '../clients/hyperliquid/staking/validator';
import { HyperliquidVaultClient } from '../clients/hyperliquid/vault/hlpvault.client';
import { HyperliquidVaultsClient } from '../clients/hyperliquid/vault/vaults.client';
import { HypurrscanClient } from '../clients/hypurrscan/auction.client';
import { HypurrscanValidationClient } from '../clients/hypurrscan/validation.client';
import { HypurrscanUnstakingClient } from '../clients/hypurrscan/unstaking.client';
import { SpotUSDCClient } from '../clients/hypurrscan/spotUSDC.client';
import { HyperliquidSpotStatsClient } from '../clients/hyperliquid/spot/spot.stats.client';
import { HypurrscanFeesClient } from '../clients/hypurrscan/fees.client';
import { HyperliquidGlobalStatsClient } from '../clients/hyperliquid/globalstats.client';
import { HyperliquidLeaderboardClient } from '../clients/hyperliquid/leaderboard/leaderboard.client';
import { HLIndexerLiquidationsClient } from '../clients/hypedexer/rest/liquidations/liquidations.client';
import { SSEManagerService } from '../services/liquidations/sse-manager.service';
import { LiquidationsWebSocketService } from '../services/liquidations/liquidations.ws.service';
import { HLIndexerTopTradersClient } from '../clients/hypedexer/rest/toptraders/toptraders.client';
import { AggregatePositioningClient } from '../clients/hyperliquid/positioning/aggregate-positioning.client';
import { PerpsPositioningLeaderboardService } from '../services/perps/perps.positioning-leaderboard.service';
import { PositioningRetentionService } from '../services/positioning/positioning.retention.service';
import { PositioningNativeVolumeService } from '../services/positioning/positioning.native-volume.service';
import { MetricsSnapshotClient } from '../clients/metrics/metrics-snapshot.client';
import { ElysiumIngestionService } from '../services/elysium/elysium-ingestion.service';
import { ElysiumAlertService } from '../services/elysium/elysium-alert.service';
import { BuilderGrowthService } from '../services/builders/builder-growth.service';
import { FundingLoanService } from '../services/portfolio-margin/pm.funding-loan.service';
import { PortfolioMarginService } from '../services/portfolio-margin/portfolio-margin.service';
import { Hip3UniverseService } from '../services/hip3/hip3-universe.service';
import { Hip3AuctionService } from '../services/hip3/hip3.auction.service';
import { Hip3EventsService } from '../services/hip3/hip3.events.service';
import { Hip3RegistryService } from '../services/hip3/hip3.registry.service';
import { Hip3RegistrationsService } from '../services/hip3/hip3.registrations.service';
import { HypeFundDaysService } from '../services/hype/hype.fund-days.service';
import { HypeLaunchService } from '../services/hype/hype.launch.service';
import { HypeFundHistoryService } from '../services/hype/hype.fund-history.service';
import { HlpDailyService } from '../services/vaults/vaults.hlp-daily.service';
import { VaultsReadLoop } from '../services/vaults/vaults.read-loop';
import { Hip4MarketsService } from '../services/hip4/hip4.markets.service';
import { ProjectsMovesService } from '../services/projects/projects.moves.service';
import { StableReserveDayService } from '../services/stable/stable.reserve-day.service';
import { ValidatorsLoop } from '../services/validators/validators.loop';
import { PriorityFeesPayersService } from '../services/priorityFees/priorityFees.payers.service';
import { ValidatorRegisterDayService } from '../services/validators/validators.register-day.service';
import { Hip4FillsFeedService } from '../services/hip4/hip4.fills-feed.service';
import { Hip4SettlementsService } from '../services/hip4/hip4.settlements.service';
import { Hip4AnalyticsService } from '../services/hip4/hip4.analytics.service';
import { SpotRegistryService } from '../services/spot/section/spot.registry.service';
import { SpotHolderChecksService } from '../services/spot/section/spot.holder-checks.service';
import { SpotDailyService } from '../services/spot/section/spot.daily.service';
import { Hip4Candles } from '../services/hip4/hip4.candles';
import { SpotBooksService } from '../services/spot/section/spot.books.service';
import { spotBookHourly } from '../services/spot/section/spot.book-hourly';
import { hip4MidHourly } from '../services/hip4/hip4.mid-hourly';
import { hypeHoldersDaily, hypeSupplyDaily } from '../services/hype/hype.supply-day';
import { GossipAuctionRecorder } from '../services/priorityFees/priorityFees.gossip-record';
import { stableFlowHourly } from '../services/stable/stable.flow-hourly';
import { validatorQueueDaily } from '../services/validators/validators.queue-day';
import { vaultTotalsDaily } from '../services/vaults/vaults.total-day';
import { SpotFillsFeedService } from '../services/spot/section/spot.fills-feed.service';
import { spotCandlesOf } from '../services/spot/token/spot.token.candles';
import { PerpsSeriesService } from '../services/perps/perps.series.service';
import { PerpsReferenceService } from '../services/perps/perps.reference.service';
import { PerpsOrderCostService } from '../services/perps/perps.ordercost.service';
import { PerpsTwapService } from '../services/perps/perps.twap.service';
import { PerpsFundingHeatService } from '../services/perps/perps.funding-heat.service';
import { PerpsFundingFillService } from '../services/perps/perps.funding-fill.service';
import { PerpsFundingPaidService } from '../services/perps/perps.funding-paid.service';
import { PerpsFundingService } from '../services/perps/perps.funding.service';
import { PerpsOiFillService } from '../services/perps/perps.oi-fill.service';
import { PerpsOiService } from '../services/perps/perps.oi.service';
import { PerpsLiquidityService } from '../services/perps/perps.liquidity.service';
import { PerpsMarketClosedService } from '../services/perps/perps.market-closed.service';
import { PerpsMarketEventsService } from '../services/perps/perps.market-events.service';
import { PerpsLiquidityRetentionService } from '../services/perps/perps.liquidity.retention.service';
import { extendedOrderCost } from '../services/perps/perps.liquidity.cost';
import { PerpsLiquidationsPageService } from '../services/perps/perps.liquidations-page.service';
import { PerpsMarketHourlyService } from '../services/perps/perps.market-hourly.service';
import { HypurrSyncService } from '../services/project/hypurr-sync/hypurr-sync.service';
import { ElysiumAnalyticsService } from '../services/elysium/elysium-analytics.service';
import { ElysiumEcosystemService } from '../services/elysium/elysium-ecosystem.service';
import { ElysiumLaunchpadMarketService } from '../services/elysium/elysium-launchpad-market.service';
import { HLIndexerActiveUsersClient } from '../clients/hypedexer/rest/activeusers/activeusers.client';
import { HLIndexerBuildersClient } from '../clients/hypedexer/rest/builders/builders-list-poller.client';
import { LiquidationsIngestionService } from '../services/liquidations/liquidations.ingestion.service';
import { LiquidationsBackfillService } from '../services/liquidations/liquidations.backfill.service';
import { runStartupFutureRepair } from '../services/liquidations/liquidations.future-repair.service';
import { TelegramWalletDispatcherService } from '../services/telegram/telegram.wallet-dispatcher.service';
import { TelegramLiquidationDispatcherService } from '../services/telegram/telegram.liquidation-dispatcher.service';
import { TelegramDocUpdateDispatcherService } from '../services/telegram/telegram.doc-update-dispatcher.service';
import { TelegramFillAlertDispatcherService } from '../services/telegram/telegram.fill-alert-dispatcher.service';
import { MarketAlertsService } from '../services/alerts/market-alerts.service';
import { TwapLiveService } from '../services/twap/twap-live.service';
import { PerpsFillsFeedService } from '../services/perps/perps.fills-feed.service';
import { PerpsOrderFlowLoopsService } from '../services/perps/perps.order-flow-loops.service';
import { enabledUnlessFalseEnv, isElysiumWorker } from '../utils/env';
import { viewScheduler } from './viewScheduler';
import { logDeduplicator } from '../utils/logDeduplicator';

export type StartupStatus = 'booting' | 'ready' | 'degraded';

export class ClientInitializerService {
  private static instance: ClientInitializerService;
  private clients: Map<string, any> = new Map();
  private startupStatus: StartupStatus = 'booting';
  private dailyBackfillTimer: NodeJS.Timeout | null = null;

  private constructor() {}

  public static getInstance(): ClientInitializerService {
    if (!ClientInitializerService.instance) {
      ClientInitializerService.instance = new ClientInitializerService();
    }
    return ClientInitializerService.instance;
  }

  public async initialize(): Promise<void> {
    try {
      this.startupStatus = 'booting';
      logDeduplicator.info('Starting client initialization...');

      if (isElysiumWorker()) {
        await this.initializeElysiumWorker();
        return;
      }

      // ✅ Redis est déjà prêt, on peut initialiser les clients directement
      logDeduplicator.info('Redis is ready, initializing clients...');

      // Initialiser le client Spot
      logDeduplicator.info('Initializing Spot client...');
      const spotClient = HyperliquidSpotClient.getInstance();
      this.clients.set('spot', spotClient);
      logDeduplicator.info('Spot client initialized successfully');

      // Bridge reserves the spot poller subtracts from the circulating supply
      // (supply parked on a token's HyperEVM system address).
      this.clients.set('spotBridgeReserve', SpotBridgeReserveService.getInstance());
      // Reads one listed token's tokenDetails a minute so token pages rarely start cold.
      this.clients.set('tokenDetailsWarmer', TokenDetailsService.getInstance());

      // Initialiser le client Perp
      logDeduplicator.info('Initializing Perp client...');
      const perpClient = HyperliquidPerpClient.getInstance();
      this.clients.set('perp', perpClient);
      logDeduplicator.info('Perp client initialized successfully');

      // Initialiser le client Spot Deploy
      const spotDeployClient = HyperliquidSpotDeployClient.getInstance();
      this.clients.set('spotDeploy', spotDeployClient);

      // Initialiser le client Validator
      const validatorClient = ValidatorClient.getInstance();
      this.clients.set('validator', validatorClient);

      // Initialiser le client Vault
      const vaultClient = HyperliquidVaultClient.getInstance();
      this.clients.set('vault', vaultClient);

      // Initialiser le client Vaults (liste des vaults)
      const vaultsClient = HyperliquidVaultsClient.getInstance();
      this.clients.set('vaults', vaultsClient);

      // Initialiser le client Spot Stats
      const spotStatsClient = HyperliquidSpotStatsClient.getInstance();
      this.clients.set('spotStats', spotStatsClient);

      // Initialiser les clients Hypurrscan
      const hypurrscanClient = HypurrscanClient.getInstance();
      this.clients.set('hypurrscanAuction', hypurrscanClient);

      const hypurrscanValidationClient = HypurrscanValidationClient.getInstance();
      this.clients.set('hypurrscanValidation', hypurrscanValidationClient);

      const hypurrscanUnstakingClient = HypurrscanUnstakingClient.getInstance();
      this.clients.set('hypurrscanUnstaking', hypurrscanUnstakingClient);

      const spotUSDCClient = SpotUSDCClient.getInstance();
      this.clients.set('spotUSDC', spotUSDCClient);

      // Initialiser le client Fees
      const feesClient = HypurrscanFeesClient.getInstance();
      this.clients.set('fees', feesClient);

      // Initialiser le client Global Stats
      const globalStatsClient = HyperliquidGlobalStatsClient.getInstance();
      this.clients.set('globalStats', globalStatsClient);

      // Initialiser le client Leaderboard
      const leaderboardClient = HyperliquidLeaderboardClient.getInstance();
      this.clients.set('leaderboard', leaderboardClient);

      // Initialiser le client Liquidations HLIndexer (polling disabled - data from historical DB)
      const liquidationsClient = HLIndexerLiquidationsClient.getInstance();
      this.clients.set('liquidations', liquidationsClient);

      // Initialiser le SSE Manager pour les liquidations temps réel (legacy, keep for backward compatibility)
      const sseManager = SSEManagerService.getInstance();
      await sseManager.initialize();
      this.clients.set('sseManager', sseManager);
      logDeduplicator.info('SSE Manager initialized successfully');

      // Initialiser le WebSocket Service pour les liquidations temps réel (new)
      const liquidationsWSService = LiquidationsWebSocketService.getInstance();
      this.clients.set('liquidationsWS', liquidationsWSService);
      logDeduplicator.info('Liquidations WebSocket Service initialized successfully');

      // Initialiser le client Top Traders (background polling + cache handled by client)
      const topTradersClient = HLIndexerTopTradersClient.getInstance();
      this.clients.set('topTraders', topTradersClient);
      logDeduplicator.info('Top Traders client initialized successfully');

      // Initialiser le client Active Users (background polling every 60s - client owns cache)
      const activeUsersClient = HLIndexerActiveUsersClient.getInstance();
      this.clients.set('activeUsers', activeUsersClient);
      logDeduplicator.info('Active Users client initialized successfully');

      // Initialiser le client Builders (background polling every 5min - client owns cache)
      const buildersClient = HLIndexerBuildersClient.getInstance();
      this.clients.set('builders', buildersClient);
      logDeduplicator.info('Builders client initialized successfully');

      // Initialiser le poller Aggregate Positioning (fan-out clearinghouseState over
      // the top-trader cohort every 60s - client owns cache)
      const positioningClient = AggregatePositioningClient.getInstance();
      this.clients.set('aggregatePositioning', positioningClient);
      logDeduplicator.info('Aggregate positioning client initialized successfully');
      // The positioning page's hourly rows: the daily deletion of what is older than 400 days.
      // startPolling() is a no-op when PERPS_POSITIONING_ENABLED=false.
      this.clients.set('positioningRetention', PositioningRetentionService.getInstance());
      // The cohort's native volume, read once an hour, so the loop leaves out a wallet that trades HIP-3 alone.
      // startPolling() is a no-op when PERPS_POSITIONING_ENABLED or PERPS_POSITIONING_NATIVE_FILTER_ENABLED is false.
      this.clients.set('positioningNativeVolume', PositioningNativeVolumeService.getInstance());

      // Initialiser le poller Metrics Snapshot (échantillonne OI total + users
      // actifs 24h toutes les 5 min → 1 point/heure en DB historique, pour les
      // courbes que personne n'a en amont)
      const metricsSnapshotClient = MetricsSnapshotClient.getInstance();
      this.clients.set('metricsSnapshot', metricsSnapshotClient);
      logDeduplicator.info('Metrics snapshot client initialized successfully');

      // Elysium ingestion (REST → historical DB: txs, bridge transfers, tokens).
      // startPolling() is a no-op when ELYSIUM_INGEST_ENABLED=false.
      const elysiumIngestion = ElysiumIngestionService.getInstance();
      this.clients.set('elysiumIngestion', elysiumIngestion);
      // The Elysium views are computed by the view scheduler from here on: what the previous
      // process left in Redis is served meanwhile, and only what is overdue is computed, two
      // views at a time. Requests never compute one.
      ElysiumAnalyticsService.getInstance().registerDefaults();
      ElysiumEcosystemService.getInstance().registerDefaults();
      // Rows the provider dated years ahead are repaired once here, before the views that count the table start
      // (LIQUIDATIONS_FUTURE_REPAIR_ENABLED, on by default; bounded to 20 s, never throws).
      await runStartupFutureRepair();
      // The Perpetuals Overview's order cost (kept warm hourly) and TWAP figures (computed only while the page is open).
      PerpsOrderCostService.getInstance().registerDefaults();
      PerpsTwapService.getInstance().registerDefaults();
      // The Perpetuals Liquidations tab: four period views and the list of markets seen in 30 days, from our own database.
      PerpsLiquidationsPageService.getInstance().registerDefaults();
      // The Perpetuals Funding tab's history: one view over the hourly table (averages and sign flips of every market).
      PerpsFundingService.getInstance().registerDefaults();
      // ...and its heat grid: the largest markets' hourly rates, one view read once an hour.
      PerpsFundingHeatService.getInstance().registerDefaults();
      // The Perpetuals Open interest tab's changes: one view over the hourly table (every market's open interest at the hours they look back to).
      PerpsOiService.getInstance().registerDefaults();
      // The Liquidity tab's paid order-cost read of the other tier A markets: registered only when
      // PERPS_LIQUIDITY_COST_EXTENDED_ENABLED=true (off by default), computed only while the tab is open.
      extendedOrderCost().registerDefaults();
      // The Positioning tab's two leaderboards: views computed only while someone asks (a no-op for what is switched off).
      PerpsPositioningLeaderboardService.getInstance().registerDefaults();
      // The HIP-4 Activity tab: the provider's daily and hourly series, two views read once an hour (a no-op when
      // HIP4_ENABLED=false or HIP4_ANALYTICS_ENABLED=false).
      Hip4AnalyticsService.getInstance().registerDefaults();
      viewScheduler.start();
      // Looks at the ingestion's status once a minute and tells someone when it needs a look
      // (here, where the views are computed, so that a view in error is seen too).
      ElysiumAlertService.getInstance().start();
      void ElysiumLaunchpadMarketService.getInstance().warm().catch(() => undefined);
      logDeduplicator.info('Elysium ingestion service initialized successfully');

      // Builder code growth (Hyperliquid per-builder daily fill files -> historical DB).
      // startPolling() is a no-op when BUILDER_GROWTH_ENABLED=false.
      this.clients.set('builderGrowth', BuilderGrowthService.getInstance());
      logDeduplicator.info('Builder growth service initialized successfully');

      // Portfolio margin accounts (leaderboard scan + borrow/lend state, all through the HypeDexer proxy).
      // startPolling() is a no-op when PM_SCAN_ENABLED=false.
      this.clients.set('portfolioMargin', PortfolioMarginService.getInstance());
      // HYPE's funding payments (paid credits): startPolling() is a no-op unless PM_FUNDING_VS_LOAN_ENABLED=true.
      this.clients.set('pmFundingLoan', FundingLoanService.getInstance());
      logDeduplicator.info('Portfolio margin service initialized successfully');

      // The largest payers of priority fees of each closed day (priority_payer_day): the Overview's own ranking when it was
      // read just after midnight, else a paid one, only with PRIORITY_FEES_PAYERS_DAILY_ENABLED=true.
      // startPolling() is a no-op when PRIORITY_FEES_ENABLED=false.
      this.clients.set('priorityFeesPayers', PriorityFeesPayersService.getInstance());
      logDeduplicator.info('Priority fees payers service initialized successfully');

      // HIP-3 universe (the data API every 60 s, Hyperliquid's frames in between).
      // startPolling() is a no-op when HIP3_UNIVERSE_ENABLED=false.
      this.clients.set('hip3Universe', Hip3UniverseService.getInstance());
      logDeduplicator.info('HIP-3 universe service initialized successfully');

      // HIP-3 registrations (the perp deploy feed every 5 min, kept as a digest in Redis).
      // startPolling() is a no-op when HIP3_ENABLED=false.
      this.clients.set('hip3Registrations', Hip3RegistrationsService.getInstance());
      logDeduplicator.info('HIP-3 registrations service initialized successfully');

      // HIP-3 deploy auction (Hyperliquid's state every 2 min, the data indexer's history on a new slot, kept in Redis).
      // startPolling() is a no-op when HIP3_ENABLED=false; the history read has its own switch, HIP3_AUCTION_HISTORY_ENABLED.
      this.clients.set('hip3Auction', Hip3AuctionService.getInstance());
      logDeduplicator.info('HIP-3 auction service initialized successfully');

      // HIP-3 DEX registry (Hyperliquid's net deposit of each DEX and stake of each deployer, hourly, kept in Redis).
      // startPolling() is a no-op when HIP3_ENABLED=false.
      this.clients.set('hip3Registry', Hip3RegistryService.getInstance());
      logDeduplicator.info('HIP-3 registry service initialized successfully');

      // HIP-3 events journal (compares the copies of the section once a minute and writes the changes to hip3_dex_event; no upstream call).
      // startPolling() is a no-op when HIP3_ENABLED=false or HIP3_EVENTS_ENABLED=false.
      this.clients.set('hip3Events', Hip3EventsService.getInstance());
      logDeduplicator.info('HIP-3 events service initialized successfully');

      // HIP-4 market list (Hyperliquid's outcomeMeta every minute and outcomeTemplates every hour, kept as one copy in Redis).
      // startPolling() is a no-op when HIP4_ENABLED=false or HIP4_MARKETS_ENABLED=false.
      this.clients.set('hip4Markets', Hip4MarketsService.getInstance());
      // HIP-4 live fills: follows the shared HypeDexer live socket (started in 5h below). start() is a no-op when
      // HIP4_ENABLED=false or HIP4_FILLS_FEED_ENABLED=false.
      this.clients.set('hip4FillsFeed', Hip4FillsFeedService.getInstance());
      logDeduplicator.info('HIP-4 markets service initialized successfully');

      // Days of the Assistance Fund's buys (one missing day at most every 5 min from Hyperliquid's free API, kept in hype_fund_day).
      // startPolling() is a no-op when HYPE_ENABLED=false or HYPE_BUYBACKS_DAILY_ENABLED=false.
      this.clients.set('hypeFundDays', HypeFundDaysService.getInstance());
      // The one-time read of the older days (paid credits): startPolling() is a no-op unless HYPE_BUYBACKS_HISTORY_ENABLED=true.
      this.clients.set('hypeFundHistory', HypeFundHistoryService.getInstance());
      // What the launch wallets hold now, once a day (one Hyperliquid read and two Hypurrscan lists, the sums kept in Redis).
      // startPolling() is a no-op when HYPE_ENABLED=false or HYPE_LAUNCH_ENABLED=false.
      this.clients.set('hypeLaunch', HypeLaunchService.getInstance());
      logDeduplicator.info('HYPE fund day services initialized successfully');
      // The largest user vaults, read one by one (one vaultDetails at most every 30 s, each vault once an hour, kept in Redis).
      // startPolling() is a no-op when VAULTS_ENABLED=false or VAULTS_READ_ENABLED=false.
      this.clients.set('vaultsReadings', VaultsReadLoop.getInstance());
      // The daily record of HLP (its series and our liquidations, free; its follower counts, paid, only with
      // VAULTS_HLP_DAILY_ENABLED=true). startPolling() is a no-op when VAULTS_ENABLED=false.
      this.clients.set('hlpDaily', HlpDailyService.getInstance());
      logDeduplicator.info('Vaults readings service initialized successfully');
      // USDC reserve of HyperCore at 00:00 UTC, one HyperEVM call a day (stable_reserve_day).
      // startPolling() is a no-op when STABLE_ENABLED=false or STABLE_RESERVE_DAILY_ENABLED=false.
      this.clients.set('stableReserveDay', StableReserveDayService.getInstance());
      logDeduplicator.info('USDC reserve day service initialized successfully');
      // TVL histories of the linked projects, about 28 free reads once a UTC day, kept as one copy in Redis and by day in project_tvl_day.
      // startPolling() is a no-op when PROJECTS_ENABLED=false or PROJECTS_MOVES_ENABLED=false.
      this.clients.set('projectsMoves', ProjectsMovesService.getInstance());
      // The largest stakers and the validators' own stakes, one address at most every 30 s, kept in Redis.
      // startPolling() is a no-op when VALIDATORS_ENABLED=false or VALIDATORS_READ_ENABLED=false.
      this.clients.set('validatorsReadings', ValidatorsLoop.getInstance());
      // The register of validators once a UTC day (validator_register_day), from the copy its poller keeps: no upstream call.
      // startPolling() is a no-op when VALIDATORS_ENABLED=false or VALIDATORS_DAILY_ENABLED=false.
      this.clients.set('validatorsRegisterDay', ValidatorRegisterDayService.getInstance());
      logDeduplicator.info('Validators readings and daily record initialized successfully');
      // HIP-4 settlement tracker: compares each reading of the market list with the last one, reads what left from
      // Hyperliquid (at most 2 a minute) and the recurring markets' instants from the provider, kept in Redis.
      // startPolling() is a no-op when HIP4_ENABLED=false or HIP4_SETTLEMENTS_ENABLED=false.
      this.clients.set('hip4Settlements', Hip4SettlementsService.getInstance());

      // Spot section: the token registry (from the details already read, no upstream call), the holder checks of the
      // market cap rule (one Hypurrscan list at most a minute), the daily candles of the listed pairs (HypeDexer) and the
      // order books of the 30 most traded pairs (Hyperliquid, every 5 min). startPolling() is a no-op when
      // SPOT_ENABLED=false, or for its own switch (SPOT_HOLDER_CHECKS_ENABLED, SPOT_DAILY_VOLUMES_ENABLED,
      // SPOT_BOOKS_ENABLED).
      this.clients.set('spotRegistry', SpotRegistryService.getInstance());
      this.clients.set('spotHolderChecks', SpotHolderChecksService.getInstance());
      this.clients.set('spotDailyVolumes', SpotDailyService.getInstance());
      // Hourly candles of the outcomes a HIP-4 market page is looking at (the provider's relay, Hyperliquid when it fails).
      // startPolling() is a no-op when HIP4_ENABLED=false or HIP4_CANDLES_ENABLED=false.
      this.clients.set('hip4Candles', Hip4Candles.getInstance());
      this.clients.set('spotBooks', SpotBooksService.getInstance());
      // One row an hour of what those books gave and of the mids of the HIP-4 outcomes, from copies already in Redis (no
      // upstream call). startPolling() is a no-op when SPOT_BOOK_HOURLY_ENABLED or HIP4_MID_HOURLY_ENABLED is false.
      this.clients.set('spotBookHourly', spotBookHourly());
      this.clients.set('hip4MidHourly', hip4MidHourly());
      // History kept for charts to come, stored nowhere before: one row a UTC day (HYPE's supply and holders, the
      // unstaking queue, the vaults' totals), an hour (USDC over the HyperEVM route) or an auction (gossip priority). Each
      // startPolling() is a no-op when its switch, or its section, is off.
      this.clients.set('hypeSupplyDaily', hypeSupplyDaily());
      this.clients.set('hypeHoldersDaily', hypeHoldersDaily());
      this.clients.set('validatorQueueDaily', validatorQueueDaily());
      this.clients.set('vaultTotalsDaily', vaultTotalsDaily());
      this.clients.set('stableFlowHourly', stableFlowHourly());
      this.clients.set('gossipAuctionRecorder', GossipAuctionRecorder.getInstance());
      // Spot live fills: the latest trades of each pair and the large trades of 24 h, from the shared HypeDexer live
      // socket (started in 5i below). start() is a no-op when SPOT_ENABLED=false or SPOT_FILLS_ENABLED=false.
      this.clients.set('spotFillsFeed', SpotFillsFeedService.getInstance());
      // Candles of the pairs a token page asks for (1 h over 14 days, 1 d over 90): HypeDexer's relay, Hyperliquid when
      // it fails, read only while a page asks. startPolling() is a no-op when SPOT_ENABLED=false or
      // SPOT_CANDLES_ENABLED=false.
      this.clients.set('spotCandlesHour', spotCandlesOf('1h'));
      this.clients.set('spotCandlesDay', spotCandlesOf('1d'));

      // Perpetuals Overview hourly lines (7 d of prices and funding of the markets it lists, kept in Redis).
      // startPolling() is a no-op when PERPS_SERIES_ENABLED=false.
      this.clients.set('perpsSeries', PerpsSeriesService.getInstance());
      logDeduplicator.info('Perps series service initialized successfully');

      // Perpetuals Overview reference data (open interest caps every 10 min, categories every hour, kept in Redis).
      // startPolling() is a no-op when PERPS_REFERENCE_ENABLED=false.
      this.clients.set('perpsReference', PerpsReferenceService.getInstance());
      logDeduplicator.info('Perps reference service initialized successfully');

      // Perpetuals hourly table: the daily deletion of rows older than 400 days (the sampling is done by the
      // metrics snapshot loop above). startPolling() is a no-op when PERPS_MARKET_HOURLY_ENABLED=false.
      this.clients.set('perpsMarketHourly', PerpsMarketHourlyService.getInstance());
      logDeduplicator.info('Perps hourly service initialized successfully');

      // Perpetuals paid funding rates (the tail reads that fill perp_market_hourly.funding_paid: HypeDexer for the
      // native markets, Hyperliquid for the HIP-3 ones). startPolling() is a no-op unless PERPS_FUNDING_PAID_ENABLED=true (off by default).
      this.clients.set('perpsFundingPaid', PerpsFundingPaidService.getInstance());
      logDeduplicator.info('Perps funding paid service initialized successfully');

      // The hourly table's past, filled once when the server starts (a background job each, never a request): the paid funding
      // rates of the last 14 days (Hyperliquid, the data provider's relay first for native markets) and the hourly open interest
      // of the last 8 days (the data provider). They fill only what the table is missing, so a restart continues. startPolling()
      // is a no-op when PERPS_FUNDING_FILL_ENABLED=false / PERPS_OI_FILL_ENABLED=false (on by default).
      this.clients.set('perpsFundingFill', PerpsFundingFillService.getInstance());
      this.clients.set('perpsOiFill', PerpsOiFillService.getInstance());
      logDeduplicator.info('Perps history fill services initialized successfully');

      // Perpetuals Liquidity tab: the books loop (tier A every 5 min, every other market every hour, one l2Book call at a
      // time behind the weight gate) and the daily deletion of its hourly rows older than 400 days. startPolling() is a
      // no-op when PERPS_LIQUIDITY_ENABLED=false; PERPS_LIQUIDITY_ALL_MARKETS_ENABLED=false stops the hourly read alone.
      this.clients.set('perpsLiquidity', PerpsLiquidityService.getInstance());
      this.clients.set('perpsLiquidityRetention', PerpsLiquidityRetentionService.getInstance());
      logDeduplicator.info('Perps liquidity services initialized successfully');

      // Perpetuals Order flow: the ring of large trades follows the shared HypeDexer live socket (started in 5g below,
      // after the live TWAP book); its two slow reads (completed trades every 5 min, daily result every 6 h, off by
      // default). All of it is a no-op when PERPS_ORDER_FLOW_ENABLED=false.
      this.clients.set('perpsFillsFeed', PerpsFillsFeedService.getInstance());
      this.clients.set('perpsOrderFlow', PerpsOrderFlowLoopsService.getInstance());
      logDeduplicator.info('Perps order flow services initialized successfully');

      // Perpetuals market page: the events tracker (compares the market snapshot with the last stored state every 15 s,
      // writes the changes to perp_market_events; no upstream call). startPolling() is a no-op when PERPS_MARKET_PAGE_ENABLED=false.
      this.clients.set('perpsMarketEvents', PerpsMarketEventsService.getInstance());
      // The closed-trades summary of each market (HypeDexer, 3 cr a market every 2 h = 13,140 cr a day by the billing rule):
      // OFF by default, startPolling() is a no-op unless PERPS_MARKET_CLOSED_ENABLED=true.
      this.clients.set('perpsMarketClosed', PerpsMarketClosedService.getInstance());
      logDeduplicator.info('Perps market page services initialized successfully');

      // Hypurr Collective ecosystem directory sync (weekly, content DB projects).
      // startPolling() is a no-op unless HYPURR_SYNC_ENABLED=true (off by default).
      this.clients.set('hypurrSync', HypurrSyncService.getInstance());

      // Initialiser le service d'ingestion des liquidations (WebSocket → DB historique)
      const ingestionService = LiquidationsIngestionService.getInstance();
      this.clients.set('liquidationsIngestion', ingestionService);
      logDeduplicator.info('Liquidations Ingestion service initialized successfully');

      // Initialiser le service de backfill des liquidations (REST → DB historique)
      const backfillService = LiquidationsBackfillService.getInstance();
      this.clients.set('liquidationsBackfill', backfillService);
      logDeduplicator.info('Liquidations Backfill service initialized successfully');

      // Initialiser le dispatcher wallet events pour le bot Telegram
      const walletDispatcher = TelegramWalletDispatcherService.getInstance();
      this.clients.set('walletDispatcher', walletDispatcher);
      logDeduplicator.info('Telegram Wallet Dispatcher service initialized successfully');

      // Initialiser le dispatcher liquidations pour le bot Telegram
      const liquidationDispatcher = TelegramLiquidationDispatcherService.getInstance();
      this.clients.set('liquidationDispatcher', liquidationDispatcher);
      logDeduplicator.info('Telegram Liquidation Dispatcher service initialized successfully');

      const docUpdateDispatcher = TelegramDocUpdateDispatcherService.getInstance();
      this.clients.set('docUpdateDispatcher', docUpdateDispatcher);
      logDeduplicator.info('Telegram Doc Update Dispatcher service initialized successfully');

      // Initialiser le dispatcher fill alerts pour le bot Telegram
      const fillAlertDispatcher = TelegramFillAlertDispatcherService.getInstance();
      this.clients.set('fillAlertDispatcher', fillAlertDispatcher);
      logDeduplicator.info('Telegram Fill Alert Dispatcher service initialized successfully');

      // Market alerts (price, funding, OI, listings, leverage, liquidation cascades)
      const marketAlerts = MarketAlertsService.getInstance();
      this.clients.set('marketAlerts', marketAlerts);
      logDeduplicator.info('Market Alerts service initialized successfully');

      // Live TWAPs: fills + status events from the HypeDexer live-data socket,
      // served on the public /ws `twap` channel. Independent of the Telegram
      // fill-alert dispatcher (they only share the socket). TWAP_LIVE_ENABLED=false switches it off.
      if (enabledUnlessFalseEnv('TWAP_LIVE_ENABLED')) {
        this.clients.set('twapLive', TwapLiveService.getInstance());
        logDeduplicator.info('Live TWAP service initialized successfully');
      }

      // Démarrer le polling pour tous les clients
      logDeduplicator.info('All clients created, starting polling...');
      await this.startAllPolling();
      this.startupStatus = 'ready';

      logDeduplicator.info('All clients initialized successfully');
    } catch (error) {
      this.startupStatus = 'degraded';
      logDeduplicator.error('Error initializing clients:', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /**
   * PROCESS_ROLE=elysium-worker: the Elysium ingestion and its day rollups alone, for a service
   * of their own. Reading pages of 1,000 transactions and summing a day of them then no longer
   * share a thread and a heap with the API and the WebSockets, and a restart of one leaves the
   * other running. The API service runs with ELYSIUM_INGEST_ENABLED=false in that setup; if both
   * ingest for a while (the order of two deploys), the per-stream Redis locks keep one at a time.
   *
   * No market poller, no socket, no cache warm-up starts here: nothing reads them in this process.
   */
  private async initializeElysiumWorker(): Promise<void> {
    logDeduplicator.info('Process role: elysium-worker, starting the Elysium ingestion only');
    if (!ElysiumIngestionService.isEnabled()) {
      logDeduplicator.warn('Process role elysium-worker with ELYSIUM_INGEST_ENABLED=false: this process does nothing');
    }
    this.clients.set('elysiumIngestion', ElysiumIngestionService.getInstance());
    await this.startAllPolling();
    this.startupStatus = 'ready';
  }

  public getStartupStatus(): StartupStatus {
    return this.startupStatus;
  }

  /**
   * Delays execution for the given number of milliseconds.
   * Used to stagger polling starts and avoid thundering herd.
   */
  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private async startAllPolling(): Promise<void> {
    logDeduplicator.info('Starting polling for all clients...');

    // 1. Start all standard polling clients with staggered delays
    //    to avoid thundering herd (all clients firing at the same instant)
    let staggerIndex = 0;
    const STAGGER_DELAY_MS = 2000; // 2s between each client start

    for (const [name, client] of this.clients.entries()) {
      if ('startPolling' in client) {
        try {
          if (staggerIndex > 0) {
            await this.delay(STAGGER_DELAY_MS);
          }
          client.startPolling();
          logDeduplicator.info(`Started polling for ${name} client (stagger: ${staggerIndex * STAGGER_DELAY_MS}ms)`);
          staggerIndex++;
        } catch (error) {
          logDeduplicator.error(`Error starting polling for ${name} client:`, {
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }
    }

    // 2. Start Liquidations WebSocket (connects and starts receiving data)
    const wsClient = this.clients.get('liquidationsWS');
    if (wsClient) {
      try {
        wsClient.start();
        logDeduplicator.info('Started Liquidations WebSocket Service');
      } catch (error) {
        logDeduplicator.error('Error starting Liquidations WebSocket Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 3. Start Ingestion Service (subscribes to WS, buffers + flushes to DB)
    const ingestionClient = this.clients.get('liquidationsIngestion');
    if (ingestionClient) {
      try {
        ingestionClient.start();
        logDeduplicator.info('Started Liquidations Ingestion Service');
      } catch (error) {
        logDeduplicator.error('Error starting Liquidations Ingestion Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 4. Run Backfill at startup + schedule daily at 03:00 UTC to fill gaps
    const backfillClient = this.clients.get('liquidationsBackfill');
    if (backfillClient) {
      void backfillClient.start()
        .then(() => {
          logDeduplicator.info('Liquidations Backfill completed (startup)');
        })
        .catch((error: unknown) => {
          logDeduplicator.error('Error during Liquidations Backfill (startup):', { error: error instanceof Error ? error.message : String(error) });
        });

      logDeduplicator.info('Started Liquidations Backfill Service in background');
      this.scheduleDailyBackfill(backfillClient);
    }

    // 5. Start Telegram Wallet Dispatcher (polls HypeDexer /completed-trades/)
    const walletDispatcher = this.clients.get('walletDispatcher');
    if (walletDispatcher) {
      try {
        walletDispatcher.start();
        logDeduplicator.info('Started Telegram Wallet Dispatcher Service');
      } catch (error) {
        logDeduplicator.error('Error starting Telegram Wallet Dispatcher Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 5c. Start Telegram Doc Update Dispatcher (polls Gitbook sitemap every 3h)
    const docUpdateDispatcher = this.clients.get('docUpdateDispatcher');
    if (docUpdateDispatcher) {
      try {
        docUpdateDispatcher.start();
        logDeduplicator.info('Started Telegram Doc Update Dispatcher Service');
      } catch (error) {
        logDeduplicator.error('Error starting Telegram Doc Update Dispatcher Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 5d. Bot release announcements are sent by the bot itself (its own
    // changelog and delivery); the backend no longer broadcasts them.

    // 5e. Start Telegram Fill Alert Dispatcher (connects to HypeDexer allFills: perp + spot fills)
    const fillAlertDispatcher = this.clients.get('fillAlertDispatcher');
    if (fillAlertDispatcher) {
      try {
        fillAlertDispatcher.start();
        logDeduplicator.info('Started Telegram Fill Alert Dispatcher Service');
      } catch (error) {
        logDeduplicator.error('Error starting Telegram Fill Alert Dispatcher Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 5f. Start the live TWAP book (shares the HypeDexer live-data socket with 5e)
    const twapLive = this.clients.get('twapLive');
    if (twapLive) {
      try {
        twapLive.start();
        logDeduplicator.info('Started Live TWAP Service');
      } catch (error) {
        logDeduplicator.error('Error starting Live TWAP Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 5g. Start the large-fills ring of the Order flow tab (the same shared socket; a failure here never reaches 5f)
    const fillsFeed = this.clients.get('perpsFillsFeed');
    if (fillsFeed) {
      try {
        fillsFeed.start();
      } catch (error) {
        logDeduplicator.error('Error starting the Perps large-fills feed:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 5h. Start the HIP-4 live fills (the same shared socket again)
    const hip4Fills = this.clients.get('hip4FillsFeed');
    if (hip4Fills) {
      try {
        hip4Fills.start();
      } catch (error) {
        logDeduplicator.error('Error starting the HIP-4 fills feed:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 5i. Start the spot live fills (the same shared socket again)
    const spotFills = this.clients.get('spotFillsFeed');
    if (spotFills) {
      try {
        spotFills.start();
      } catch (error) {
        logDeduplicator.error('Error starting the Spot fills feed:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 6. Start Telegram Liquidation Dispatcher (subscribes to LiquidationsWebSocketService)
    const liquidationDispatcher = this.clients.get('liquidationDispatcher');
    if (liquidationDispatcher) {
      try {
        liquidationDispatcher.start();
        logDeduplicator.info('Started Telegram Liquidation Dispatcher Service');
      } catch (error) {
        logDeduplicator.error('Error starting Telegram Liquidation Dispatcher Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // 7. Start market alerts (reads the perp snapshot cache + liquidation stream)
    const marketAlerts = this.clients.get('marketAlerts');
    if (marketAlerts) {
      try {
        marketAlerts.start();
        logDeduplicator.info('Started Market Alerts Service');
      } catch (error) {
        logDeduplicator.error('Error starting Market Alerts Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    logDeduplicator.info('All client polling started successfully');
  }

  private scheduleDailyBackfill(backfillClient: { start: () => Promise<void> }): void {
    const scheduleNext = (): void => {
      const now = new Date();
      const next = new Date(now);
      next.setUTCHours(3, 0, 0, 0);
      if (next.getTime() <= now.getTime()) {
        next.setUTCDate(next.getUTCDate() + 1);
      }
      const delay = next.getTime() - now.getTime();

      logDeduplicator.info('Daily backfill scheduled', {
        nextRun: next.toISOString(),
        delayMs: delay,
      });

      this.dailyBackfillTimer = setTimeout(() => {
        logDeduplicator.info('Starting daily backfill');
        void backfillClient.start()
          .then(() => { logDeduplicator.info('Daily backfill completed'); })
          .catch((error: unknown) => { logDeduplicator.error('Daily backfill error:', { error: error instanceof Error ? error.message : String(error) }); })
          .finally(() => { scheduleNext(); });
      }, delay);
    };

    scheduleNext();
  }

  public async stopAllPolling(): Promise<void> {
    // No new view computation; the ones running end with the process.
    viewScheduler.stop();
    ElysiumAlertService.getInstance().stop();

    // Stop daily backfill timer
    if (this.dailyBackfillTimer) {
      clearTimeout(this.dailyBackfillTimer);
      this.dailyBackfillTimer = null;
    }

    // Stop liquidation dispatcher
    const liquidationDispatcher = this.clients.get('liquidationDispatcher');
    if (liquidationDispatcher) {
      try {
        liquidationDispatcher.stop();
        logDeduplicator.info('Telegram Liquidation Dispatcher Service stopped');
      } catch (error) {
        logDeduplicator.error('Error stopping Telegram Liquidation Dispatcher Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Stop wallet dispatcher
    const walletDispatcher = this.clients.get('walletDispatcher');
    if (walletDispatcher) {
      try {
        walletDispatcher.stop();
        logDeduplicator.info('Telegram Wallet Dispatcher Service stopped');
      } catch (error) {
        logDeduplicator.error('Error stopping Telegram Wallet Dispatcher Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    const docUpdateDispatcher = this.clients.get('docUpdateDispatcher');
    if (docUpdateDispatcher) {
      try {
        docUpdateDispatcher.stop();
        logDeduplicator.info('Telegram Doc Update Dispatcher Service stopped');
      } catch (error) {
        logDeduplicator.error('Error stopping Telegram Doc Update Dispatcher Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    const marketAlerts = this.clients.get('marketAlerts');
    if (marketAlerts) {
      try {
        await marketAlerts.stop();
      } catch (error) {
        logDeduplicator.error('Error stopping Market Alerts Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Stop the live TWAP book (releases its hold on the shared live-data socket)
    const twapLive = this.clients.get('twapLive');
    if (twapLive) {
      try {
        twapLive.stop();
        logDeduplicator.info('Live TWAP Service stopped');
      } catch (error) {
        logDeduplicator.error('Error stopping Live TWAP Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Stop the large-fills ring (releases its hold on the shared live-data socket)
    const fillsFeed = this.clients.get('perpsFillsFeed');
    if (fillsFeed) {
      try {
        fillsFeed.stop();
      } catch (error) {
        logDeduplicator.error('Error stopping the Perps large-fills feed:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Stop the HIP-4 live fills (releases its hold on the shared socket)
    const hip4Fills = this.clients.get('hip4FillsFeed');
    if (hip4Fills) {
      try {
        hip4Fills.stop();
      } catch (error) {
        logDeduplicator.error('Error stopping the HIP-4 fills feed:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Stop the spot live fills (releases its hold on the shared socket)
    const spotFills = this.clients.get('spotFillsFeed');
    if (spotFills) {
      try {
        spotFills.stop();
      } catch (error) {
        logDeduplicator.error('Error stopping the Spot fills feed:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Stop fill alert dispatcher
    const fillAlertDispatcher = this.clients.get('fillAlertDispatcher');
    if (fillAlertDispatcher) {
      try {
        fillAlertDispatcher.stop();
        logDeduplicator.info('Telegram Fill Alert Dispatcher Service stopped');
      } catch (error) {
        logDeduplicator.error('Error stopping Telegram Fill Alert Dispatcher Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }


    // Stop ingestion FIRST — flush remaining batch before disconnecting DB
    const ingestionClient = this.clients.get('liquidationsIngestion');
    if (ingestionClient) {
      try {
        await ingestionClient.stop();
        logDeduplicator.info('Liquidations Ingestion Service stopped (final flush complete)');
      } catch (error) {
        logDeduplicator.error('Error stopping Liquidations Ingestion Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Stop backfill (sets flag to halt on next page)
    const backfillClient = this.clients.get('liquidationsBackfill');
    if (backfillClient) {
      try {
        backfillClient.stop();
        logDeduplicator.info('Liquidations Backfill Service stopped');
      } catch (error) {
        logDeduplicator.error('Error stopping Liquidations Backfill Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Stop WS
    const wsClient = this.clients.get('liquidationsWS');
    if (wsClient) {
      try {
        wsClient.stop();
        logDeduplicator.info('Liquidations WebSocket Service stopped');
      } catch (error) {
        logDeduplicator.error('Error stopping Liquidations WebSocket Service:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Stop SSE Manager
    const sseClient = this.clients.get('sseManager');
    if (sseClient && 'shutdown' in sseClient) {
      try {
        sseClient.shutdown();
        logDeduplicator.info('SSE Manager shutdown successfully');
      } catch (error) {
        logDeduplicator.error('Error shutting down SSE Manager:', { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Stop all standard polling clients
    for (const [name, client] of this.clients.entries()) {
      if ('stopPolling' in client) {
        try {
          client.stopPolling();
          logDeduplicator.info(`Stopped polling for ${name} client`);
        } catch (error) {
          logDeduplicator.error(`Error stopping polling for ${name} client:`, { error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  }
}
