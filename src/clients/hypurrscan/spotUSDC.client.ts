import { RETIRED_STABLECOIN_NAME } from '../../constants/retired-stablecoin';
import { BaseApiService } from '../../core/base.api.service';
import { SpotUSDCData } from '../../types/market.types';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { redisService } from '../../core/redis.service';
import { CircuitBreakerService } from '../../core/circuit.breaker.service';
import { RateLimiterService } from '../../core/hyperLiquid.ratelimiter.service';

/** The series also carries the stablecoin that is no longer issued: its fields are dropped here, so that nothing downstream names or counts it. */
const DROPPED_FIELDS: ReadonlySet<string> = new Set([`totalSpot${RETIRED_STABLECOIN_NAME}`, `${RETIRED_STABLECOIN_NAME}_holdersCount`, `${RETIRED_STABLECOIN_NAME}_HIP2`]);
const keptFields = (point: SpotUSDCData) => Object.fromEntries(Object.entries(point).filter(([field]) => !DROPPED_FIELDS.has(field)));

export class SpotUSDCClient extends BaseApiService {
  private static instance: SpotUSDCClient;
  private static readonly API_URL = process.env.HYPURRSCAN_API_URL || 'https://api.hypurrscan.io';
  private static readonly REQUEST_WEIGHT = 1;
  private static readonly MAX_WEIGHT_PER_MINUTE = 1000;

  private readonly CACHE_KEY_RAW = 'spotUSDC:raw_data';
  private readonly UPDATE_CHANNEL = 'spotUSDC:data:updated';
  private readonly UPDATE_INTERVAL = 60000;
  private pollingInterval: NodeJS.Timeout | null = null;
  private circuitBreaker: CircuitBreakerService;
  private rateLimiter: RateLimiterService;

  private constructor() {
    super(SpotUSDCClient.API_URL);
    this.circuitBreaker = CircuitBreakerService.getInstance('spotUSDC');
    this.rateLimiter = RateLimiterService.getInstance('spotUSDC', {
      maxWeightPerMinute: SpotUSDCClient.MAX_WEIGHT_PER_MINUTE,
      requestWeight: SpotUSDCClient.REQUEST_WEIGHT
    });
  }

  public static getInstance(): SpotUSDCClient {
    if (!SpotUSDCClient.instance) {
      SpotUSDCClient.instance = new SpotUSDCClient();
    }
    return SpotUSDCClient.instance;
  }

  public startPolling(): void {
    if (this.pollingInterval) {
      logDeduplicator.warn('SpotUSDC polling already started');
      return;
    }

    logDeduplicator.info('Starting SpotUSDC polling');
    this.pollingInterval = startGuardedInterval(
      'SpotUSDC polling',
      () => this.updateSpotUSDCData(),
      this.UPDATE_INTERVAL
    );
  }

  public stopPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
      logDeduplicator.info('SpotUSDC polling stopped');
    }
  }

  private async updateSpotUSDCData(): Promise<void> {
    try {
      // The whole series, oldest point first (~800 points), not one object.
      const series = await this.circuitBreaker.execute(() =>
        this.get<SpotUSDCData[]>('/spotUSDC')
      );

      if (!Array.isArray(series) || series.length === 0) {
        // Readers expect a non-empty array: keep the last good series.
        logDeduplicator.warn('SpotUSDC: unexpected payload, cache left as is', {
          type: Array.isArray(series) ? 'empty array' : typeof series
        });
        return;
      }

      await redisService.setIfChanged(this.CACHE_KEY_RAW, JSON.stringify(series.map(keptFields)));
      await redisService.publish(this.UPDATE_CHANNEL, JSON.stringify({
        type: 'DATA_UPDATED',
        timestamp: Date.now()
      }));

      const latest = series[series.length - 1];
      logDeduplicator.info('SpotUSDC data updated successfully', {
        points: series.length,
        lastUpdate: latest.lastUpdate,
        totalSpotUSDC: latest.totalSpotUSDC
      });
    } catch (error) {
      logDeduplicator.error('Failed to update SpotUSDC data:', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  public static getRequestWeight(): number {
    return SpotUSDCClient.REQUEST_WEIGHT;
  }

  public checkRateLimit(ip: string): boolean {
    return this.rateLimiter.checkRateLimit(ip);
  }
} 