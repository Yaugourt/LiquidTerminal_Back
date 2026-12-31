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
  /** How often it looks while the day has no row: `DAILY_RECORD_EVERY_MS` unless its read waits for a place (`PLACE_LOOK_MS`). */
  lookMs?: number;
  /** The row of `day`, from what was read in it; null while there is nothing to write (the next look asks again). */
  row: (day: string, now: number) => Promise<Row | null>;
  table: DayTable<Row>;
}

/** Under the 10 minutes of the slow looks by more than their jitter, so that a failed one still has the next. */
const FAILED_LOOK_WAIT_MS = 0.8 * DAILY_RECORD_EVERY_MS;

export interface DailyRecorderDeps {
  lock: typeof withDistributedLock;
  now: () => number;
}

/**
 * Keeps one row a UTC day of something no upstream gives the past of: the first reading of the day, written once. A look every
 * 10 minutes, or every few seconds for a record that waits for its place in Hyperliquid's minute; it does nothing once the day is
 * stored (known without asking the database). A look that failed is followed by 8 minutes without one, whatever the pace. A day
 * nothing was read in has no row. Once a day, after the row, the rows over 1,100 days old are deleted. Never throws.
 */
export class DailyRecorder<Row> {
  private timer: NodeJS.Timeout | null = null;
  private doneFor: string | null = null;
  /** The day the table was seen without a row for: not asked again at every look. */
  private absentFor: string | null = null;
  private nextLookAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly record: DailyRecord<Row>,
    private readonly deps: DailyRecorderDeps = { lock: withDistributedLock, now: Date.now }
  ) {}

  public startPolling(): void {
    if (this.timer || !this.record.enabled()) return;
    this.timer = startGuardedInterval(this.record.name, () => this.tick(), this.record.lookMs ?? DAILY_RECORD_EVERY_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look. @returns the day it stored, or null. */
  public async tick(): Promise<string | null> {
    const day = dayOf(this.deps.now());
    if (this.doneFor === day || this.deps.now() < this.nextLookAt) return null;
    const { name, lockKey, row, table } = this.record;
    let stored: string | null = null;
    try {
      await this.deps.lock(lockKey, DAILY_RECORD_LOCK_TTL_S, async () => {
        if (this.absentFor === day || !(await table.has(day))) {
          this.absentFor = day;
          const found = await row(day, this.deps.now());
          if (found === null) return;
          if (await table.save(found)) stored = day;
        }
        await table.deleteBefore(addDays(day, -DAILY_RECORD_KEEP_DAYS));
        this.doneFor = day;
      });
    } catch (error) {
      this.nextLookAt = this.deps.now() + FAILED_LOOK_WAIT_MS;
      logDeduplicator.warn(`${name}: a look failed, the next one tries again`, { day, error: error instanceof Error ? error.message : String(error) });
    }
    return stored;
  }
}
