import { BaseApiService } from '../../../core/base.api.service';
import { ValidatorSummary } from '../../../types/staking.types';
import { CircuitBreakerService } from '../../../core/circuit.breaker.service';
import { RateLimiterService } from '../../../core/hyperLiquid.ratelimiter.service';
import { redisService } from '../../../core/redis.service';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { startGuardedInterval } from '../../../utils/guardedInterval';
import { REGISTER_AT_KEY } from '../../../constants/validators';
import { validatorsEnabled } from '../../../utils/validators-switches';
import { adaptiveReadGate } from '../fast-poll';
import { HypeDexerInfoClient, viaInfoProxy } from '../../hypedexer/rest/info/info.client';

/** Where the validators are read first: HypeDexer's /info relay, or Hyperliquid itself (the former behaviour). */
export type ValidatorsSource = 'relay' | 'hyperliquid';

/**
 * `VALIDATORS_SOURCE`: `hyperliquid` reads Hyperliquid only, as before the relay;
 * anything else (unset, `relay`) reads the relay first. A switch for production,
 * so the source can change without a deploy.
 */
export function validatorsSourceFromEnv(): ValidatorsSource {
  const value = process.env.VALIDATORS_SOURCE?.trim().toLowerCase();
  if (value && value !== 'relay' && value !== 'hyperliquid') {
    logDeduplicator.warn('Unknown VALIDATORS_SOURCE, reading the relay first', { value });
  }
  return value === 'hyperliquid' ? 'hyperliquid' : 'relay';
}

/**
 * BK-P-04: the validator set, polled every 10 s into Redis.
 *
 * Read through HypeDexer's /info relay first (6 credits a call, no Hyperliquid
 * weight), Hyperliquid's own /info only as a fallback when the relay fails.
 */
export class ValidatorClient extends BaseApiService {
  private static instance: ValidatorClient;
  private static readonly API_URL = (process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info';
  private static readonly REQUEST_WEIGHT = 20;
  private static readonly MAX_WEIGHT_PER_MINUTE = 1200;

  private readonly CACHE_KEY = 'staking:validators:raw_data';
  private readonly UPDATE_CHANNEL = 'staking:validators:updated';
  /**
   * A tick every 10 s. Through the relay every tick reads (no Hyperliquid weight
   * to save). Straight from Hyperliquid (`VALIDATORS_SOURCE=hyperliquid`) a tick
   * reads while Hyperliquid weight has room, else every 30 s (as before 2026-10-30).
   */
  private readonly UPDATE_INTERVAL = 10000;
  private readonly SLOW_INTERVAL = 30000;
  /**
   * While the relay fails, Hyperliquid is read at the slow pace the weight rule
   * (BK-L-28) falls back to under pressure, whatever the room: weight 20 → 40 a
   * minute at most, however many ticks the relay failed.
   */
  private static readonly DIRECT_MIN_INTERVAL_MS = 30000;
  private readonly shouldRead = adaptiveReadGate(this.SLOW_INTERVAL);
  private readonly source: ValidatorsSource = validatorsSourceFromEnv();
  private lastUpdate: number = 0;
  private lastDirectRead: number = 0;
  private pollingInterval: NodeJS.Timeout | null = null;

  private circuitBreaker: CircuitBreakerService;
  private rateLimiter: RateLimiterService;

  private constructor() {
    super(ValidatorClient.API_URL);
    this.circuitBreaker = CircuitBreakerService.getInstance('staking');
    this.rateLimiter = RateLimiterService.getInstance('staking', {
      maxWeightPerMinute: ValidatorClient.MAX_WEIGHT_PER_MINUTE,
      requestWeight: ValidatorClient.REQUEST_WEIGHT
    });
  }

  public static getInstance(): ValidatorClient {
    if (!ValidatorClient.instance) {
      ValidatorClient.instance = new ValidatorClient();
    }
    return ValidatorClient.instance;
  }

  public startPolling(): void {
    if (this.pollingInterval) {
      logDeduplicator.warn('Validator polling already started');
      return;
    }

    logDeduplicator.info('Starting validator polling', { source: this.source });
    this.pollingInterval = startGuardedInterval('Validator polling', () => this.tick(), this.UPDATE_INTERVAL);
  }

  public stopPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
      logDeduplicator.info('Validator polling stopped');
    }
  }

  /**
   * One poll tick. The Hyperliquid weight gate (BK-L-28) only holds back a
   * direct read: a relay read spends no Hyperliquid weight, so it is never
   * slowed by it (the fallback is paced inside `readSummaries`).
   */
  private tick(): Promise<void> {
    return this.source === 'relay' || this.shouldRead() ? this.updateValidators() : Promise.resolve();
  }

  private readFromHyperliquid(): Promise<ValidatorSummary[]> {
    return this.circuitBreaker.execute(() =>
      this.post<ValidatorSummary[]>('', {
        type: "validatorSummaries"
      })
    );
  }

  /**
   * The validators through the relay, from Hyperliquid when the relay fails
   * (error, timeout, breaker open, answer that is no validator list). null: the
   * relay is down and the last direct read is too recent
   * (DIRECT_MIN_INTERVAL_MS) to spend 20 more weight on; Redis keeps the last
   * copy. `force` (a cold cache) always reads.
   */
  private readSummaries(force: boolean): Promise<ValidatorSummary[] | null> {
    if (this.source === 'hyperliquid') return this.readFromHyperliquid();
    return viaInfoProxy<ValidatorSummary[] | null>(
      'validatorSummaries',
      () => HypeDexerInfoClient.getInstance().validatorSummaries(),
      async () => {
        const now = Date.now();
        if (!force && now - this.lastDirectRead < ValidatorClient.DIRECT_MIN_INTERVAL_MS) return null;
        this.lastDirectRead = now;
        return this.readFromHyperliquid();
      }
    );
  }

  private async updateValidators(force = false): Promise<void> {
    try {
      const startedAt = Date.now();
      const data = await this.circuitBreaker.execute(() => 
        this.post<ValidatorSummary[]>('', {
          type: "validatorSummaries"
        })
      );
      
      const data = await this.readSummaries(force);
      if (!data) return;

      await redisService.setIfChanged(this.CACHE_KEY, JSON.stringify(data));
      // After the register: the Validators section dates its figures with it.
      if (validatorsEnabled()) await redisService.set(REGISTER_AT_KEY, String(startedAt));
      const now = Date.now();
      await redisService.publish(this.UPDATE_CHANNEL, JSON.stringify({
        type: 'DATA_UPDATED',
        timestamp: now
      }));
      this.lastUpdate = now;
      logDeduplicator.info('Validators data updated successfully', {
        count: data.length,
        lastUpdate: this.lastUpdate
      });
    } catch (error) {
      logDeduplicator.error('Failed to update validators data:', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  public async getValidatorSummariesRaw(): Promise<ValidatorSummary[]> {
    try {
      const cached = await redisService.get(this.CACHE_KEY);
      if (cached) {
        logDeduplicator.info('Retrieved validators from cache', {
          lastUpdate: this.lastUpdate
        });
        return JSON.parse(cached) as ValidatorSummary[];
      }

      // Si pas de données en cache, forcer une mise à jour
      logDeduplicator.warn('No validators in cache, forcing update');
      await this.updateValidators(true);
      const freshData = await redisService.get(this.CACHE_KEY);
      if (!freshData) {
        throw new Error('Failed to get validators data after update');
      }
      return JSON.parse(freshData) as ValidatorSummary[];
    } catch (error) {
      logDeduplicator.error('Error fetching validator summaries:', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  public checkRateLimit(ip: string): boolean {
    return this.rateLimiter.checkRateLimit(ip);
  }

  public static getRequestWeight(): number {
    return ValidatorClient.REQUEST_WEIGHT;
  }
} 