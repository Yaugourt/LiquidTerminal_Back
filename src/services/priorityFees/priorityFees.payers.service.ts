import { HypeDexerUsersIndexerClient } from '../../clients/hypedexer/rest/users/users-indexer.client';
import { PRIORITY_FEES_PAYERS_LIMIT, priorityFeesCopyKey } from '../../constants/priorityFees';
import {
  PAYERS_COMPARED_DAYS,
  PAYERS_DAY_LOCK,
  PAYERS_DAY_LOCK_TTL_S,
  PAYERS_DAY_TICK_MS,
  PAYERS_DAY_TRIES,
  PAYERS_DAY_TRIES_KEY,
  PAYERS_DAYS_MEMO_MS,
  PAYERS_DAYS_SHOWN,
  PAYERS_DAYS_TIMEOUT_MS,
} from '../../constants/priorityFees.payers';
import type { PfPayer } from '../../contracts/priorityFees/overview';
import { PriorityPayerDayRepository } from '../../repositories/prisma/priority-payer-day.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { NO_TRIES, takeTry, type PaidTries } from '../../utils/paid-read-guard';
import { serializeFigures } from '../../utils/serializeFigures';
import { strictRedis, type StrictStorage } from '../../utils/strict-redis';
import { DAY_MS } from '../perps/perps.history';
import type { SerializedAnswer } from '../perps/perps.markets';
import { readPayers, type DailyRow } from './priorityFees.inputs';
import type { Copy } from './priorityFees.overview';
import { buildPriorityFeesPayers, closedDayAt, mayPayAt, storedFrom, type StoredPayers } from './priorityFees.payers';
import { priorityFeesEnabled, priorityFeesPayersDailyEnabled } from './priorityFees.switches';

export interface PriorityFeesPayersDeps {
  storage: StrictStorage;
  /** The paid read: the 100 largest payers of the last 24 hours. */
  rank: () => Promise<PfPayer[]>;
  days: Pick<PriorityPayerDayRepository, 'save' | 'has'> & { read: (from: string) => Promise<StoredPayers[]> };
  lock: typeof withDistributedLock;
  /** The section. Off, nothing runs. */
  enabled: () => boolean;
  /** The paid read. */
  paid: () => boolean;
  now: () => number;
}
const defaultDeps = (): PriorityFeesPayersDeps => {
  const repository = new PriorityPayerDayRepository();
  return {
    storage: strictRedis,
    rank: async () => readPayers(await HypeDexerUsersIndexerClient.getInstance().getLeaderboard({ by: 'priority_fees', hours: 24, limit: PRIORITY_FEES_PAYERS_LIMIT })),
    days: { save: (one) => repository.save(one), has: (day) => repository.has(day), read: (from) => repository.readDays(from, { timeoutMs: PAYERS_DAYS_TIMEOUT_MS }) },
    lock: withDistributedLock,
    enabled: priorityFeesEnabled,
    paid: priorityFeesPayersDailyEnabled,
    now: Date.now,
  };
};

/**
 * The 100 largest payers of each closed UTC day (`priority_payer_day`), for `GET /priority-fees/payers/daily`. The data
 * indexer ranks the last 24 hours only, so a day is taken within the hour after its end or never.
 *
 * - Free: the ranking the Overview read for somebody in the first minutes of the day is that day's: it is stored as it is.
 * - PAID, 12 credits a day, nothing once: without one after 10 minutes, the ranking is read, only with
 *   `PRIORITY_FEES_PAYERS_DAILY_ENABLED=true` (off by default). A visitor never starts a read.
 */
export class PriorityFeesPayersService {
  private static instance: PriorityFeesPayersService;

  private timer: NodeJS.Timeout | null = null;
  private held: { until: number; stored: StoredPayers[] | null } = { until: 0, stored: null };

  constructor(private readonly deps: PriorityFeesPayersDeps = defaultDeps()) {}

  public static getInstance(): PriorityFeesPayersService {
    if (!PriorityFeesPayersService.instance) PriorityFeesPayersService.instance = new PriorityFeesPayersService();
    return PriorityFeesPayersService.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    logDeduplicator.info('Priority fees, payers by day: started', { paid: this.deps.paid() });
    this.timer = startGuardedInterval('Priority fees payers by day', () => this.step(), PAYERS_DAY_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look: one paid call at most. Never throws: what failed is tried again while the hour lasts. */
  public async step(): Promise<void> {
    if (!this.deps.enabled() || closedDayAt(this.deps.now()) === null) return;
    try {
      await this.deps.lock(PAYERS_DAY_LOCK, PAYERS_DAY_LOCK_TTL_S, () => this.take(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('Priority fees, payers by day: the day could not be kept', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async take(): Promise<void> {
    const now = this.deps.now();
    const day = closedDayAt(now);
    if (day === null || (await this.deps.days.has(day))) return;
    const free = storedFrom(await this.copy<PfPayer[]>('payers24h'), day);
    if (free) return this.keep(free);
    if (!this.deps.paid() || !mayPayAt(now)) return;
    const raw = await this.deps.storage.load(PAYERS_DAY_TRIES_KEY);
    const tries = takeTry(raw ? (JSON.parse(raw) as PaidTries) : NO_TRIES, now, PAYERS_DAY_TRIES);
    if (!tries) return;
    // The try is stored before the call: when it cannot be, there is no call.
    await this.deps.storage.save(PAYERS_DAY_TRIES_KEY, JSON.stringify(tries));
    const paid = storedFrom({ readAt: this.deps.now(), data: await this.deps.rank() }, day);
    if (!paid) throw new Error('The ranking is empty, or came after the first hour of the day');
    await this.keep(paid);
    await this.deps.storage.save(PAYERS_DAY_TRIES_KEY, JSON.stringify({ ...tries, failedAt: null }));
  }

  private async keep(one: StoredPayers): Promise<void> {
    await this.deps.days.save(one);
    this.held = { until: 0, stored: this.held.stored };
  }

  /** A copy of the Overview, as it is: nothing is read upstream for it. */
  private async copy<T>(input: 'payers24h' | 'daily'): Promise<Copy<T> | null> {
    const raw = await this.deps.storage.load(priorityFeesCopyKey(input));
    return raw ? (JSON.parse(raw) as Copy<T>) : null;
  }

  /** The stored days, read from the database once per 5 minutes; after a failure the days held stay, and the next try waits a minute. */
  private async stored(now: number): Promise<StoredPayers[] | null> {
    if (now < this.held.until) return this.held.stored;
    const from = new Date(now - (PAYERS_DAYS_SHOWN + PAYERS_COMPARED_DAYS + 1) * DAY_MS).toISOString().slice(0, 10);
    try {
      this.held = { until: now + PAYERS_DAYS_MEMO_MS, stored: await this.deps.days.read(from) };
    } catch (error) {
      logDeduplicator.warn('Priority fees, payers by day: the stored days could not be read', { error: error instanceof Error ? error.message : String(error) });
      this.held = { until: now + 60_000, stored: this.held.stored };
    }
    return this.held.stored;
  }

  /** Null when the section is off (a 503). */
  public async answer(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const now = this.deps.now();
    const [stored, totals] = await Promise.all([this.stored(now), this.copy<DailyRow[]>('daily').catch(() => null)]);
    return serializeFigures('priority-fees-payers', buildPriorityFeesPayers({ stored, totals, collecting: this.deps.paid(), now }));
  }
}
