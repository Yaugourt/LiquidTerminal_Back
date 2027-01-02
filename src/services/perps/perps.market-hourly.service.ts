import {
  MARKET_HOURLY_FIRST_RETENTION_DELAY_MS,
  MARKET_HOURLY_KEEP_DAYS,
  MARKET_HOURLY_MAX_BATCHES,
  MARKET_HOURLY_DELETE_BATCH,
  MARKET_HOURLY_RETENTION_EVERY_MS,
  MARKET_HOURLY_RETENTION_LOCK,
  MARKET_HOURLY_RETENTION_LOCK_TTL_S,
} from '../../constants/perps.market-hourly';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { DAY_MS, snapshotUnfitReason } from './perps.history';
import { hourStartOf, marketHourBatch } from './perps.market-hourly';
import type { PerpsSnapshot } from './perps.snapshot.service';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface MarketHourlyDeps {
  repository: Pick<PerpMarketHourlyRepository, 'upsertHour' | 'deleteOlderThan'>;
  lock: typeof withDistributedLock;
  now: () => number;
}

const defaultDeps = (): MarketHourlyDeps => ({
  repository: new PerpMarketHourlyRepository(),
  lock: withDistributedLock,
  now: Date.now,
});

/**
 * The hourly table of the Perpetuals markets (`perp_market_hourly`): its sampler and its retention.
 *
 * - Sampling is NOT a loop of its own. The metrics loop (`MetricsSnapshotClient`, every 5 minutes, under
 *   its own lock, which is what already samples `perps_ov_oi`) hands this service the snapshot it has
 *   just read, so a market's row and the Overview's total come from the same snapshot, and a figure is
 *   never sampled twice or by two clocks. Never an upstream call: the snapshot is a copy in RAM or Redis.
 * - A partial or stale snapshot writes nothing: that hour stays a missing hour.
 * - Once a day, rows older than 400 days are deleted, in batches, by one instance (a lock).
 * - `PERPS_MARKET_HOURLY_ENABLED=false` switches both off.
 */
export class PerpsMarketHourlyService {
  private static instance: PerpsMarketHourlyService;

  private firstRun: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** The hour for which a skipped sample was last logged: one line an hour, not one every 5 minutes. */
  private skipLoggedHour = 0;

  constructor(private readonly deps: MarketHourlyDeps = defaultDeps()) {}

  public static getInstance(): PerpsMarketHourlyService {
    if (!PerpsMarketHourlyService.instance) PerpsMarketHourlyService.instance = new PerpsMarketHourlyService();
    return PerpsMarketHourlyService.instance;
  }

  /**
   * Writes the state of every market for the hour `now` falls in. Best effort, never throws: a failed
   * statement loses this sample only, the next one (5 minutes later) writes the hour again.
   *
   * @returns the number of rows written, 0 when nothing was (switched off, snapshot not fit, or a failure).
   */
  public async sample(snapshot: PerpsSnapshot | null, now: number): Promise<number> {
    if (!enabledUnlessFalseEnv('PERPS_MARKET_HOURLY_ENABLED')) return 0;
    try {
      const { batch, skipped, dropped } = marketHourBatch(snapshot, now);
      const hour = hourStartOf(now);
      if (dropped > 0) logDeduplicator.warn('Perps hourly: markets left out, their id does not fit the table', { dropped });
      if (batch === null) {
        // A snapshot that is not fit is already reported once an hour by the metrics loop, which asks the
        // same question of the same snapshot: only the other reason (a whole snapshot with no figure) is said here.
        if (snapshotUnfitReason(snapshot) === null && this.skipLoggedHour !== hour) {
          this.skipLoggedHour = hour;
          logDeduplicator.warn('Perps hourly: the markets are not sampled (logged once an hour)', { reason: skipped });
        }
        return 0;
      }
      return await this.deps.repository.upsertHour(batch);
    } catch (error) {
      logDeduplicator.warn('Perps hourly: a sample was not written, the next one writes the hour again', {
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  }

  /**
   * Deletes every row older than the 400 days the table keeps, 10,000 at a time, under a lock so one
   * instance does it. Never throws. A run that meets its batch bound stops there and the next run
   * (tomorrow) continues.
   *
   * @returns the number of rows deleted; 0 too when another instance holds the lock.
   */
  public async runRetention(): Promise<number> {
    if (!enabledUnlessFalseEnv('PERPS_MARKET_HOURLY_ENABLED')) return 0;
    let deleted = 0;
    try {
      const before = hourStartOf(this.deps.now()) - MARKET_HOURLY_KEEP_DAYS * DAY_MS;
      await this.deps.lock(
        MARKET_HOURLY_RETENTION_LOCK,
        MARKET_HOURLY_RETENTION_LOCK_TTL_S,
        async () => {
          for (let batch = 0; batch < MARKET_HOURLY_MAX_BATCHES; batch++) {
            const count = await this.deps.repository.deleteOlderThan(before, MARKET_HOURLY_DELETE_BATCH);
            deleted += count;
            if (count < MARKET_HOURLY_DELETE_BATCH) break;
          }
        },
        { renew: true }
      );
      if (deleted > 0) logDeduplicator.info('Perps hourly: old rows deleted', { deleted, keepDays: MARKET_HOURLY_KEEP_DAYS });
    } catch (error) {
      logDeduplicator.warn('Perps hourly: the retention run failed, it runs again tomorrow', {
        deleted,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return deleted;
  }

  /** Starts the daily retention (registered with the client initializer). Sampling needs no start: the metrics loop calls it. */
  public startPolling(): void {
    if (this.timer || this.firstRun) return;
    if (!enabledUnlessFalseEnv('PERPS_MARKET_HOURLY_ENABLED')) {
      logDeduplicator.info('Perps hourly table disabled (PERPS_MARKET_HOURLY_ENABLED=false)');
      return;
    }
    // The first run waits, so it does not join the burst of everything that starts with the process.
    this.firstRun = setTimeout(() => {
      this.firstRun = null;
      void this.runRetention();
      this.timer = setInterval(() => void this.runRetention(), MARKET_HOURLY_RETENTION_EVERY_MS);
      this.timer.unref?.();
    }, MARKET_HOURLY_FIRST_RETENTION_DELAY_MS);
    this.firstRun.unref?.();
    logDeduplicator.info('Perps hourly retention started', { keepDays: MARKET_HOURLY_KEEP_DAYS });
  }

  public stopPolling(): void {
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.timer) clearInterval(this.timer);
    this.firstRun = null;
    this.timer = null;
  }
}
