import { CircuitBreakerService } from '../../../../core/circuit.breaker.service';
import { RateLimiterService } from '../../../../core/hyperLiquid.ratelimiter.service';
import { logDeduplicator } from '../../../../utils/logDeduplicator';
import { HYPEDEXER_API_URL, hypedexerJsonHeaders } from '../shared/hypedexer-api.config';
import { HypeDexerBaseClient } from '../shared/hypedexer-base.client';

export interface IndexerAnalyticsFillsStatsQuery {
  hours?: number;
  coin?: string | null;
}

/** Same query shape as fills stats (OpenAPI: hours 1–168, optional coin). */
export type IndexerAnalyticsPriorityFeesStatsQuery = IndexerAnalyticsFillsStatsQuery;

/**
 * HypeDexer REST — Analytics (GET /analytics/fills/stats).
 */
export class HypeDexerAnalyticsIndexerClient extends HypeDexerBaseClient {
  private static instance: HypeDexerAnalyticsIndexerClient;
  private static readonly REQUEST_WEIGHT = 10;
  private static readonly MAX_WEIGHT_PER_MINUTE = 1000;

  private circuitBreaker: CircuitBreakerService;
  private rateLimiter: RateLimiterService;

  private constructor() {
    super(HYPEDEXER_API_URL, hypedexerJsonHeaders);
    this.circuitBreaker = CircuitBreakerService.getInstance('hypedexer-analytics');
    this.rateLimiter = RateLimiterService.getInstance('hypedexer-analytics', {
      maxWeightPerMinute: HypeDexerAnalyticsIndexerClient.MAX_WEIGHT_PER_MINUTE,
      requestWeight: HypeDexerAnalyticsIndexerClient.REQUEST_WEIGHT,
    });
  }

  public static getInstance(): HypeDexerAnalyticsIndexerClient {
    if (!HypeDexerAnalyticsIndexerClient.instance) {
      HypeDexerAnalyticsIndexerClient.instance = new HypeDexerAnalyticsIndexerClient();
    }
    return HypeDexerAnalyticsIndexerClient.instance;
  }

  public checkRateLimit(ip: string): boolean {
    return this.rateLimiter.checkRateLimit(ip);
  }

  private buildFillsStatsQuery(params: IndexerAnalyticsFillsStatsQuery): string {
    const sp = new URLSearchParams();
    if (params.hours !== undefined && params.hours !== null) {
      sp.append('hours', String(params.hours));
    }
    if (params.coin !== undefined && params.coin !== null && params.coin !== '') {
      sp.append('coin', params.coin);
    }
    const s = sp.toString();
    return s ? `?${s}` : '';
  }

  public async getFillsStats(params: IndexerAnalyticsFillsStatsQuery = {}): Promise<unknown> {
    return this.circuitBreaker.execute(async () => {
      const q = this.buildFillsStatsQuery(params);
      const path = `/analytics/fills/stats${q}`;
      logDeduplicator.info('HypeDexerAnalyticsIndexerClient.getFillsStats', { path });
      return this.getUnwrapped<unknown>(path);
    });
  }

  public async getPriorityFeesStats(
    params: IndexerAnalyticsPriorityFeesStatsQuery = {}
  ): Promise<unknown> {
    return this.circuitBreaker.execute(async () => {
      const q = this.buildFillsStatsQuery(params);
      const path = `/analytics/priority-fees/stats${q}`;
      logDeduplicator.info('HypeDexerAnalyticsIndexerClient.getPriorityFeesStats', { path });
      return this.getUnwrapped<unknown>(path);
    });
  }

  /**
   * Daily HyperCore **order priority** burn chart — not HyperEVM, and not the
   * whole of priority fees.
   *
   * Hyperliquid runs two priority mechanisms, both on HyperCore and both
   * burning HYPE. This endpoint counts only the first:
   *  - order priority (write): a rate the order sets, 100% at most, charged
   *    from undelegated staking balance on filled notional (IOC) or on resting
   *    notional (ALO, whether or not it fills). 8 bps is not a cap: above it an
   *    IOC order is no faster, the rate only breaks ties;
   *  - gossip priority (read): two Dutch auctions on a three-minute cycle for
   *    faster market-data reads, charged from spot balance, each auction
   *    resetting at 10x its last winning bid with a 0.1 HYPE floor.
   *    Served separately by `/hip3/priority-fees/gossip/*`.
   *
   * HyperEVM priority fees are a third, unrelated stream and are not here
   * either. Anything consuming this as "priority fees" is understating them.
   *
   * @see https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/priority-fees
   *
   * Server caps the window around ~42 days regardless of the query.
   * Returns `{ data: [{ date, fills, fillsWithFee, totalGas, uniqueUsers }] }`
   * where `totalGas` is the daily HYPE amount burned.
   */
  public async getPriorityFeesChartDaily(): Promise<unknown> {
    return this.circuitBreaker.execute(async () => {
      const path = `/analytics/priority-fees/chart/daily`;
      logDeduplicator.info('HypeDexerAnalyticsIndexerClient.getPriorityFeesChartDaily', { path });
      return this.getUnwrapped<unknown>(path);
    });
  }
}
