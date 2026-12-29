import { HypeDexerInfoClient } from '../../clients/hypedexer/rest/info/info.client';
import {
  FUNDING_LOAN_RATE_EVERY_MS,
  FUNDING_LOAN_COIN,
  FUNDING_LOAN_KEY,
  FUNDING_LOAN_LOCK,
  FUNDING_LOAN_LOCK_TTL_S,
  FUNDING_LOAN_TICK_MS,
  FUNDING_LOAN_TOKEN,
  FUNDING_LOAN_TRIES,
} from '../../constants/pm.funding-loan';
import { withDistributedLock } from '../../utils/distributedLock';
import { enabledOnlyIfTrueEnv } from '../../utils/env';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { takeTry } from '../../utils/paid-read-guard';
import { strictRedis, type StrictStorage } from '../../utils/strict-redis';
import { serializeFigures } from '../../utils/serializeFigures';
import { relayPayments } from '../perps/perps.funding-fill';
import type { SerializedAnswer } from '../perps/perps.markets';
import { buildFundingLoan, emptyFundingStore, nextWindow, withPayments, type FundingStore } from './pm.funding-loan';
import type { PmHistoryRead } from './pm.history';
import { PortfolioMarginService } from './portfolio-margin.service';

export interface FundingLoanDeps {
  storage: StrictStorage;
  /** The paid read: HYPE's payments between two times, through the relay. */
  payments: (startTime: number, endTime: number) => Promise<unknown[]>;
  /** The readings of the USDC borrow rate: the copy the page's history panel keeps. */
  loan: () => Promise<PmHistoryRead>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): FundingLoanDeps => ({
  storage: strictRedis,
  payments: (startTime, endTime) => HypeDexerInfoClient.getInstance().fundingHistory(FUNDING_LOAN_COIN, startTime, endTime),
  loan: () => PortfolioMarginService.getInstance().getHistoryRead(FUNDING_LOAN_TOKEN.index),
  lock: withDistributedLock,
  enabled: () => enabledOnlyIfTrueEnv('PM_FUNDING_VS_LOAN_ENABLED'),
  now: Date.now,
});

/**
 * HYPE's funding payments since 23 Sep 2026 (100 days at most), kept in Redis, for `GET /portfolio-margin/funding-vs-loan`.
 * PAID: 3 credits a call by the relay's rule, five calls once for the past, then six a day. OFF unless
 * `PM_FUNDING_VS_LOAN_ENABLED=true`: off, nothing is started or read. A visitor never starts a read of the funding.
 */
export class FundingLoanService {
  private static instance: FundingLoanService;

  private timer: NodeJS.Timeout | null = null;
  private loan: PmHistoryRead | null = null;

  constructor(private readonly deps: FundingLoanDeps = defaultDeps()) {}

  public static getInstance(): FundingLoanService {
    if (!FundingLoanService.instance) FundingLoanService.instance = new FundingLoanService();
    return FundingLoanService.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    logDeduplicator.info('Portfolio margin, funding against loan: switched on');
    this.timer = startGuardedInterval('Portfolio margin funding', () => this.step(), FUNDING_LOAN_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look: one call at most. Never throws: what failed is tried again later. */
  public async step(): Promise<void> {
    if (!this.deps.enabled()) return;
    try {
      await this.deps.lock(FUNDING_LOAN_LOCK, FUNDING_LOAN_LOCK_TTL_S, () => this.read(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('Portfolio margin, funding against loan: a read failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** The try is stored before the call: when it cannot be, there is no call. */
  private async read(): Promise<void> {
    const now = this.deps.now();
    const store = await this.load(now);
    const window = nextWindow(store, now);
    const tries = window && takeTry(store.tries, now, FUNDING_LOAN_TRIES);
    if (!window || !tries) return;
    await this.save({ ...store, tries });
    const payments = relayPayments(await this.deps.payments(window.startTime, window.endTime), FUNDING_LOAN_COIN);
    await this.save({ ...withPayments(store, payments, window, now), tries: { ...tries, failedAt: null } });
  }

  private async load(now: number): Promise<FundingStore> {
    const raw = await this.deps.storage.load(FUNDING_LOAN_KEY);
    return raw ? (JSON.parse(raw) as FundingStore) : emptyFundingStore(now);
  }

  private save(store: FundingStore): Promise<void> {
    return this.deps.storage.save(FUNDING_LOAN_KEY, JSON.stringify(store));
  }

  /** The loan's readings, asked again once an hour at most; the last ones when they cannot be. */
  private async loanRead(now: number): Promise<PmHistoryRead | null> {
    if (this.loan && now - this.loan.readAt < FUNDING_LOAN_RATE_EVERY_MS) return this.loan;
    try {
      this.loan = await this.deps.loan();
    } catch (error) {
      logDeduplicator.warn('Portfolio margin, funding against loan: the loan rate could not be read', { error: error instanceof Error ? error.message : String(error) });
    }
    return this.loan;
  }

  public async answer(): Promise<SerializedAnswer> {
    const now = this.deps.now();
    if (!this.deps.enabled()) return serializeFigures('pm-funding-loan', buildFundingLoan(null, null, now));
    const store = await this.load(now);
    return serializeFigures('pm-funding-loan', buildFundingLoan(store, store.readAt === null ? null : await this.loanRead(now), now));
  }
}
