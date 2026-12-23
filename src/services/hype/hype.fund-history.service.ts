import {
  FUND_DAYS_LOCK_TTL_S,
  FUND_HISTORY_LOCK,
  FUND_HISTORY_MAX_FAILURES,
  FUND_HISTORY_MAX_PAGES,
  FUND_HISTORY_PAGE_ROWS,
  FUND_HISTORY_TICK_MS,
  fundHistoryCredits,
  HYPE_ASSISTANCE_FUND,
} from '../../constants/hype';
import { HypeDexerUserFillsWindowClient, type UserFillsPage } from '../../clients/hypedexer/rest/fills/user-fills-window.client';
import { HypeFundDayRepository } from '../../repositories/prisma/hype-fund-day.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { msOfDay } from './hype.days';
import { fillTime, foldFundDay, readFundFills } from './hype.fund';
import { lastMsOfDay, readAllPages } from './hype.fund-read';
import { historyDays, historyState } from './hype.history';
import { hypeSpotCoins } from './hype.sources';
import { fundHistoryEnabled, fundHistoryFrom, fundHistoryMaxCredits } from './hype.switches';

export interface FundHistoryDeps {
  repository: Pick<HypeFundDayRepository, 'save' | 'storedDays' | 'creditsSpent'>;
  page: (address: string, startTime: number, endTime: number, limit: number) => Promise<UserFillsPage>;
  coins: () => Promise<ReadonlySet<string>>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  from: () => string;
  maxCredits: () => number;
  now: () => number;
}

const defaultDeps = (): FundHistoryDeps => ({
  repository: new HypeFundDayRepository(),
  page: (...args) => HypeDexerUserFillsWindowClient.getInstance().page(...args),
  coins: hypeSpotCoins,
  lock: withDistributedLock,
  enabled: fundHistoryEnabled,
  from: fundHistoryFrom,
  maxCredits: fundHistoryMaxCredits,
  now: Date.now,
});

class CreditCapReached extends Error {}

/**
 * The ONE-TIME read of the fund's days before the free API's reach, from HypeDexer. It spends paid credits, so it is OFF
 * unless `HYPE_BUYBACKS_HISTORY_ENABLED=true`: off, nothing is started, read or queried.
 *
 * One day a minute, at most 60 pages of 1,000 rows a day, and an estimated spend that never passes the cap: what each stored
 * day cost is in its row, so a restart goes on from the missing days and from what was already spent. A day is whole when as
 * many rows came as the source says it holds. A day that is not, or whose executions have no trade id, is stored apart
 * (`complete` false) and never paid for again. Five failures in a row stop it until the process restarts. Never started by
 * a visitor.
 */
export class HypeFundHistoryService {
  private static instance: HypeFundHistoryService;

  private timer: NodeJS.Timeout | null = null;
  private failures = 0;
  /** Credits of reads that failed before their day could be stored, in this process. */
  private lost = 0;

  constructor(private readonly deps: FundHistoryDeps = defaultDeps()) {}

  public static getInstance(): HypeFundHistoryService {
    if (!HypeFundHistoryService.instance) HypeFundHistoryService.instance = new HypeFundHistoryService();
    return HypeFundHistoryService.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    logDeduplicator.info('HYPE fund history: switched on', { from: this.deps.from(), maxCredits: this.deps.maxCredits() });
    this.timer = startGuardedInterval(
      'HYPE fund history',
      async () => {
        if ((await this.step()) === 'over') this.stopPolling();
      },
      FUND_HISTORY_TICK_MS
    );
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One step. @returns the day it stored, `over` when nothing more will be read by this process, or null to try again later. */
  public async step(): Promise<string | 'over' | null> {
    if (!this.deps.enabled() || this.failures >= FUND_HISTORY_MAX_FAILURES) return 'over';
    let result: string | 'over' | null = null;
    try {
      await this.deps.lock(
        FUND_HISTORY_LOCK,
        FUND_DAYS_LOCK_TTL_S,
        async () => {
          result = await this.readNext();
        },
        { renew: true }
      );
      this.failures = 0;
    } catch (error) {
      if (error instanceof CreditCapReached) {
        logDeduplicator.warn('HYPE fund history: stopped, the credit cap would be passed', { maxCredits: this.deps.maxCredits() });
        return 'over';
      }
      this.failures++;
      logDeduplicator.warn('HYPE fund history: a day was not read', { failures: this.failures, error: error instanceof Error ? error.message : String(error) });
    }
    return result;
  }

  private async readNext(): Promise<string | 'over' | null> {
    const { repository, now } = this.deps;
    const stored = await repository.storedDays();
    const [day] = historyDays(stored, this.deps.from(), now());
    if (day === undefined) return historyState(stored, true, this.deps.from(), now()).state === 'done' ? 'over' : null;

    const before = (await repository.creditsSpent()) + this.lost;
    const coins = await this.deps.coins();
    const start = msOfDay(day);
    let credits = 0;
    let total: number | null = null;
    try {
      const rows = await readAllPages(
        start,
        FUND_HISTORY_PAGE_ROWS,
        FUND_HISTORY_MAX_PAGES,
        async (from) => {
          if (before + credits + fundHistoryCredits(FUND_HISTORY_PAGE_ROWS) > this.deps.maxCredits()) throw new CreditCapReached();
          const page = await this.deps.page(HYPE_ASSISTANCE_FUND, from, lastMsOfDay(start), FUND_HISTORY_PAGE_ROWS);
          credits += fundHistoryCredits(page.rows.length);
          if (from === start) total = page.total;
          return page.rows;
        },
        (row) => fillTime(row.time)
      );
      const figures = foldFundDay(day, readFundFills(rows, coins));
      // An empty answer proves nothing, and a source that holds more rows than it gave was not read whole.
      const whole = rows.length > 0 && total !== null && rows.length === total;
      await repository.save({ ...figures, complete: whole && figures.unverified.fills === 0, source: 'hypedexer', readAt: now(), credits });
      logDeduplicator.info('HYPE fund history: a day was stored', { day, rows: rows.length, total, unverified: figures.unverified.fills, duplicates: figures.duplicates, spent: before + credits });
      return day;
    } catch (error) {
      this.lost += credits;
      throw error;
    }
  }
}
