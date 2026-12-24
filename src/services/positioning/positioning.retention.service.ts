import {
  POSITIONING_DELETE_BATCH,
  POSITIONING_KEEP_DAYS,
  POSITIONING_MAX_BATCHES,
  POSITIONING_RETENTION_LOCK,
  POSITIONING_RETENTION_LOCK_TTL_S,
} from '../../constants/perps.positioning';
import {
  MARKET_HOURLY_FIRST_RETENTION_DELAY_MS,
  MARKET_HOURLY_RETENTION_EVERY_MS,
} from '../../constants/perps.market-hourly';
import { PositioningRepository } from '../../repositories/prisma/positioning.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { DAY_MS } from '../perps/perps.history';
import { hourStartOf } from '../perps/perps.market-hourly';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface PositioningRetentionDeps {
  repository: Pick<PositioningRepository, 'deleteCoinRowsOlderThan' | 'clearCohortsOlderThan'>;
  lock: typeof withDistributedLock;
  now: () => number;
}

const defaultDeps = (): PositioningRetentionDeps => ({
  repository: new PositioningRepository(),
  lock: withDistributedLock,
  now: Date.now,
});

/**
 * The daily deletion of what the positioning page keeps by the hour: coin rows older than 400 days are deleted
 * and the cohort of an older snapshot row is emptied (the row itself stays: it is the total history of the old
 * route). 10,000 rows at a time, under a lock so that one instance does it. Follows the page's switch
 * (`PERPS_POSITIONING_ENABLED=false` runs nothing). Never throws.
 */
export class PositioningRetentionService {
  private static instance: PositioningRetentionService;

  private firstRun: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: PositioningRetentionDeps = defaultDeps()) {}

  public static getInstance(): PositioningRetentionService {
    if (!PositioningRetentionService.instance) PositioningRetentionService.instance = new PositioningRetentionService();
    return PositioningRetentionService.instance;
  }

  /**
   * One run: batches of at most 10,000 rows until a batch is short, at most 200 batches (a run that meets
   * its bound stops and the next one, tomorrow, continues).
   *
   * @returns the rows deleted plus the cohorts emptied; 0 too when another instance holds the lock.
   */
  public async run(): Promise<number> {
    if (!enabledUnlessFalseEnv('PERPS_POSITIONING_ENABLED')) return 0;
    let touched = 0;
    try {
      const before = hourStartOf(this.deps.now()) - POSITIONING_KEEP_DAYS * DAY_MS;
      await this.deps.lock(
        POSITIONING_RETENTION_LOCK,
        POSITIONING_RETENTION_LOCK_TTL_S,
        async () => {
          for (const step of [this.deps.repository.deleteCoinRowsOlderThan, this.deps.repository.clearCohortsOlderThan]) {
            for (let batch = 0; batch < POSITIONING_MAX_BATCHES; batch++) {
              const count = await step.call(this.deps.repository, before, POSITIONING_DELETE_BATCH);
              touched += count;
              if (count < POSITIONING_DELETE_BATCH) break;
            }
          }
        },
        { renew: true }
      );
      if (touched > 0) logDeduplicator.info('Positioning: old rows deleted', { touched, keepDays: POSITIONING_KEEP_DAYS });
    } catch (error) {
      logDeduplicator.warn('Positioning: the retention run failed, it runs again tomorrow', {
        touched,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return touched;
  }

  /** Starts the daily run (registered with the client initializer), the first one after the start-up burst. */
  public startPolling(): void {
    if (this.timer || this.firstRun) return;
    if (!enabledUnlessFalseEnv('PERPS_POSITIONING_ENABLED')) {
      logDeduplicator.info('Positioning retention disabled (PERPS_POSITIONING_ENABLED=false)');
      return;
    }
    this.firstRun = setTimeout(() => {
      this.firstRun = null;
      void this.run();
      this.timer = setInterval(() => void this.run(), MARKET_HOURLY_RETENTION_EVERY_MS);
      this.timer.unref?.();
    }, MARKET_HOURLY_FIRST_RETENTION_DELAY_MS);
    this.firstRun.unref?.();
    logDeduplicator.info('Positioning retention started', { keepDays: POSITIONING_KEEP_DAYS });
  }

  public stopPolling(): void {
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.timer) clearInterval(this.timer);
    this.firstRun = null;
    this.timer = null;
  }
}
