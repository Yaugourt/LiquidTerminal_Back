import { DAILY_RECORD_EVERY_MS, DAILY_RECORD_KEEP_DAYS, DAILY_RECORD_LOCK_TTL_S } from '../../constants/daily-records';
import type { DayTable } from '../../repositories/prisma/daily-records.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { addDays, dayOf } from '../hype/hype.days';

export interface DailyRecord<Row> {
  name: string;
  lockKey: string;
  enabled: () => boolean;
  /** The row of `day`, from what was read in it; null while there is nothing to write (the next look asks again). */
  row: (day: string, now: number) => Promise<Row | null>;
  table: DayTable<Row>;
}

export interface DailyRecorderDeps {
  lock: typeof withDistributedLock;
  now: () => number;
}

/**
 * Keeps one row a UTC day of something no upstream gives the past of: the first reading of the day, written once. A look every
 * 10 minutes, which does nothing once the day is stored (known without asking the database). A day nothing was read in has no
 * row. Once a day, after the row, the rows over 1,100 days old are deleted. Never throws.
 */
export class DailyRecorder<Row> {
  private timer: NodeJS.Timeout | null = null;
  private doneFor: string | null = null;

  constructor(
    private readonly record: DailyRecord<Row>,
    private readonly deps: DailyRecorderDeps = { lock: withDistributedLock, now: Date.now }
  ) {}

  public startPolling(): void {
    if (this.timer || !this.record.enabled()) return;
    this.timer = startGuardedInterval(this.record.name, () => this.tick(), DAILY_RECORD_EVERY_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look. @returns the day it stored, or null. */
  public async tick(): Promise<string | null> {
    const day = dayOf(this.deps.now());
    if (this.doneFor === day) return null;
    const { name, lockKey, row, table } = this.record;
    let stored: string | null = null;
    try {
      await this.deps.lock(lockKey, DAILY_RECORD_LOCK_TTL_S, async () => {
        if (!(await table.has(day))) {
          const found = await row(day, this.deps.now());
          if (found === null) return;
          if (await table.save(found)) stored = day;
        }
        await table.deleteBefore(addDays(day, -DAILY_RECORD_KEEP_DAYS));
        this.doneFor = day;
      });
    } catch (error) {
      logDeduplicator.warn(`${name}: a look failed, the next one tries again`, { day, error: error instanceof Error ? error.message : String(error) });
    }
    return stored;
  }
}
