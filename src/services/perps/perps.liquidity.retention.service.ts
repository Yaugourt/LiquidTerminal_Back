import {
  LIQUIDITY_DELETE_BATCH,
  LIQUIDITY_KEEP_DAYS,
  LIQUIDITY_MAX_BATCHES,
  LIQUIDITY_RETENTION_LOCK,
  LIQUIDITY_RETENTION_LOCK_TTL_S,
} from '../../constants/perps.liquidity';
import { MARKET_HOURLY_FIRST_RETENTION_DELAY_MS, MARKET_HOURLY_RETENTION_EVERY_MS } from '../../constants/perps.market-hourly';
import { PerpLiquidityHourlyRepository } from '../../repositories/prisma/perp-liquidity-hourly.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { DAY_MS } from './perps.history';
import { hourStartOf } from './perps.market-hourly';
import { PerpsLiquidityService } from './perps.liquidity.service';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface LiquidityRetentionDeps {
  repository: Pick<PerpLiquidityHourlyRepository, 'deleteOlderThan'>;
  lock: typeof withDistributedLock;
  now: () => number;
}

const defaultDeps = (): LiquidityRetentionDeps => ({ repository: new PerpLiquidityHourlyRepository(), lock: withDistributedLock, now: Date.now });

/**
 * The daily deletion of `perp_liquidity_hourly` rows older than 400 days, 10,000 at a time, under a lock so that
 * one instance does it. Follows the page's switch. Never throws.
 */
export class PerpsLiquidityRetentionService {
  private static instance: PerpsLiquidityRetentionService;

  private firstRun: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: LiquidityRetentionDeps = defaultDeps()) {}

  public static getInstance(): PerpsLiquidityRetentionService {
    if (!PerpsLiquidityRetentionService.instance) PerpsLiquidityRetentionService.instance = new PerpsLiquidityRetentionService();
    return PerpsLiquidityRetentionService.instance;
  }

  /**
   * One run: batches of at most 10,000 rows until a batch is short, at most 1,000 batches (a run that meets its bound
   * stops and the next one, tomorrow, continues).
   *
   * @returns the rows deleted; 0 too when another instance holds the lock.
   */
  public async run(): Promise<number> {
    if (!PerpsLiquidityService.enabled()) return 0;
    let deleted = 0;
    try {
      const before = hourStartOf(this.deps.now()) - LIQUIDITY_KEEP_DAYS * DAY_MS;
      await this.deps.lock(
        LIQUIDITY_RETENTION_LOCK,
        LIQUIDITY_RETENTION_LOCK_TTL_S,
        async () => {
          for (let batch = 0; batch < LIQUIDITY_MAX_BATCHES; batch++) {
            const count = await this.deps.repository.deleteOlderThan(before, LIQUIDITY_DELETE_BATCH);
            deleted += count;
            if (count < LIQUIDITY_DELETE_BATCH) break;
          }
        },
        { renew: true }
      );
      if (deleted > 0) logDeduplicator.info('Perps liquidity: old rows deleted', { deleted, keepDays: LIQUIDITY_KEEP_DAYS });
    } catch (error) {
      logDeduplicator.warn('Perps liquidity: the retention run failed, it runs again tomorrow', { deleted, error: error instanceof Error ? error.message : String(error) });
    }
    return deleted;
  }

  /** Starts the daily run (registered with the client initializer), the first one after the start-up burst. */
  public startPolling(): void {
    if (this.timer || this.firstRun) return;
    if (!PerpsLiquidityService.enabled()) return;
    this.firstRun = setTimeout(() => {
      this.firstRun = null;
      void this.run();
      this.timer = setInterval(() => void this.run(), MARKET_HOURLY_RETENTION_EVERY_MS);
      this.timer.unref?.();
    }, MARKET_HOURLY_FIRST_RETENTION_DELAY_MS);
    this.firstRun.unref?.();
    logDeduplicator.info('Perps liquidity retention started', { keepDays: LIQUIDITY_KEEP_DAYS });
  }

  public stopPolling(): void {
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.timer) clearInterval(this.timer);
    this.firstRun = null;
    this.timer = null;
  }
}
