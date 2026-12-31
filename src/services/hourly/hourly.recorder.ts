import { HOURLY_RECORD_CLEAN_EVERY_MS, HOURLY_RECORD_EVERY_MS, HOURLY_RECORD_KEEP_DAYS, HOURLY_RECORD_LOCK_TTL_S } from '../../constants/hourly-records';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { DAY_MS } from '../perps/perps.history';
import { hourStartOf } from '../perps/perps.market-hourly';

export interface HourlyRecord<Row> {
  name: string;
  lockKey: string;
  enabled: () => boolean;
  /** How often it looks: `HOURLY_RECORD_EVERY_MS` unless its read waits for a place (`PLACE_LOOK_MS`). */
  lookMs?: number;
  /** False: this look does nothing and asks nobody. */
  due?: (now: number) => boolean;
  /**
   * The rows of the hour that starts at `hourMs`, from copies already held: only what was read in that hour. The USDC flows give
   * the hours that are over instead (`stable.flow-hourly.ts`).
   */
  rows: (hourMs: number, now: number) => Promise<Row[]>;
  /** Writes the rows; one already there is replaced by a later read of the same hour. */
  save: (rows: Row[]) => Promise<number>;
  deleteBefore: (hourMs: number) => Promise<number>;
}

export interface HourlyRecorderDeps {
  lock: typeof withDistributedLock;
  now: () => number;
}

/**
 * Keeps one row an hour of something no upstream gives the past of. A look every 10 minutes writes what the copies hold
 * of the current hour, so the last read of the hour stays, and a restart loses at most the time it lasted. No upstream
 * call, but for the USDC flows, whose copy goes on when it is asked for: they look every few seconds while they wait. An hour nothing was read in has no row. Once a day
 * the rows over 400 days old are deleted. Never throws.
 */
export class HourlyRecorder<Row> {
  private timer: NodeJS.Timeout | null = null;
  private cleanedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly record: HourlyRecord<Row>,
    private readonly deps: HourlyRecorderDeps = { lock: withDistributedLock, now: Date.now }
  ) {}

  public startPolling(): void {
    if (this.timer || !this.record.enabled()) return;
    this.timer = startGuardedInterval(this.record.name, () => this.tick(), this.record.lookMs ?? HOURLY_RECORD_EVERY_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look. @returns the rows written. */
  public async tick(): Promise<number> {
    if (this.record.due?.(this.deps.now()) === false) return 0;
    let written = 0;
    try {
      await this.deps.lock(this.record.lockKey, HOURLY_RECORD_LOCK_TTL_S, async () => {
        const now = this.deps.now();
        const rows = await this.record.rows(hourStartOf(now), now);
        if (rows.length > 0) written = await this.record.save(rows);
        if (now - this.cleanedAt < HOURLY_RECORD_CLEAN_EVERY_MS) return;
        await this.record.deleteBefore(hourStartOf(now) - HOURLY_RECORD_KEEP_DAYS * DAY_MS);
        this.cleanedAt = now;
      });
    } catch (error) {
      logDeduplicator.warn(`${this.record.name}: a look failed, the next one tries again`, { error: error instanceof Error ? error.message : String(error) });
    }
    return written;
  }
}
