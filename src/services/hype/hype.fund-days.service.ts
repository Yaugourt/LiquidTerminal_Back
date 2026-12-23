import { FUND_DAYS_LOCK, FUND_DAYS_LOCK_TTL_S, FUND_DAYS_LOOKBACK, FUND_DAYS_SETTLE_MS, FUND_DAYS_TICK_MS } from '../../constants/hype';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidHypeClient } from '../../clients/hyperliquid/hype/hype.client';
import { HypeFundDayRepository } from '../../repositories/prisma/hype-fund-day.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { addDays, DAY_MS, dayOf, eachDay, HOUR_MS, msOfDay } from './hype.days';
import { foldFundDay, readFundFills } from './hype.fund';
import { dayStillHeld, lastMsOfDay, readFreeFills, readHorizon, type FreeFillsClient } from './hype.fund-read';
import { hypeSpotCoins } from './hype.sources';
import { fundDaysEnabled } from './hype.switches';

export interface FundDaysDeps {
  repository: Pick<HypeFundDayRepository, 'save' | 'storedDays'>;
  client: FreeFillsClient;
  coins: () => Promise<ReadonlySet<string>>;
  lock: typeof withDistributedLock;
  hasRoom: () => boolean;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): FundDaysDeps => ({
  repository: new HypeFundDayRepository(),
  client: HyperliquidHypeClient.getInstance(),
  coins: hypeSpotCoins,
  lock: withDistributedLock,
  hasRoom: hyperliquidHasRoom,
  enabled: fundDaysEnabled,
  now: Date.now,
});

/**
 * The daily job of `hype_fund_day`: every full UTC day of the Assistance Fund's buys, from Hyperliquid's free API.
 *
 * A look every 5 minutes reads at most ONE day, the oldest one still reachable first (it is the one about to be lost), and
 * only while Hyperliquid's weight has room. Once every reachable day is stored a look costs one small query a day turn and
 * nothing upstream. A day is stored whole only when a fill older than it is still there AFTER it was read; else it is stored
 * as incomplete, which the page says. Never throws, never started by a visitor.
 */
export class HypeFundDaysService {
  private static instance: HypeFundDaysService;

  private timer: NodeJS.Timeout | null = null;
  /** The last day for which nothing was left to read: no look does anything until the next day is over. */
  private doneFor: string | null = null;
  private horizon: { at: number; oldest: number | null } | null = null;

  constructor(private readonly deps: FundDaysDeps = defaultDeps()) {}

  public static getInstance(): HypeFundDaysService {
    if (!HypeFundDaysService.instance) HypeFundDaysService.instance = new HypeFundDaysService();
    return HypeFundDaysService.instance;
  }

  public startPolling(): void {
    if (this.timer) return;
    if (!this.deps.enabled()) {
      logDeduplicator.info('HYPE fund days: the daily job is switched off');
      return;
    }
    this.timer = startGuardedInterval('HYPE fund days', () => this.step(), FUND_DAYS_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look. @returns the day it stored, or null. */
  public async step(): Promise<string | null> {
    if (!this.deps.enabled()) return null;
    const lastOver = dayOf(this.deps.now() - FUND_DAYS_SETTLE_MS - DAY_MS);
    if (this.doneFor === lastOver || !this.deps.hasRoom()) return null;
    let stored: string | null = null;
    try {
      await this.deps.lock(
        FUND_DAYS_LOCK,
        FUND_DAYS_LOCK_TTL_S,
        async () => {
          stored = await this.readOldestMissing(lastOver);
        },
        { renew: true }
      );
    } catch (error) {
      logDeduplicator.warn('HYPE fund days: a day was not read, the next look tries again', { error: error instanceof Error ? error.message : String(error) });
    }
    return stored;
  }

  private async readOldestMissing(lastOver: string): Promise<string | null> {
    const known = new Set((await this.deps.repository.storedDays()).map((d) => d.day));
    const absent = eachDay(addDays(lastOver, 1 - FUND_DAYS_LOOKBACK), lastOver).filter((day) => !known.has(day));
    if (absent.length === 0) {
      this.doneFor = lastOver;
      return null;
    }
    const oldest = await this.oldestFill();
    // A day over before the oldest fill held is out of reach: it stays without a row, which reads "not read".
    const day = absent.find((d) => oldest !== null && msOfDay(d) + DAY_MS > oldest);
    if (day === undefined) {
      this.doneFor = lastOver;
      return null;
    }
    const start = msOfDay(day);
    const coins = await this.deps.coins();
    const figures = foldFundDay(day, readFundFills(await readFreeFills(this.deps.client, start, lastMsOfDay(start)), coins));
    const complete = (await dayStillHeld(this.deps.client, start, this.deps.now())) && figures.unverified.fills === 0;
    await this.deps.repository.save({ ...figures, complete, source: 'hyperliquid', readAt: this.deps.now(), credits: 0 });
    logDeduplicator.info('HYPE fund days: a day was stored', { day, fills: figures.fills, complete });
    return day;
  }

  /** Hyperliquid's oldest fill, read again after an hour. It only moves forward, so an old value never skips a reachable day. */
  private async oldestFill(): Promise<number | null> {
    const now = this.deps.now();
    if (!this.horizon || now - this.horizon.at > HOUR_MS) this.horizon = { at: now, oldest: await readHorizon(this.deps.client, now) };
    return this.horizon.oldest;
  }
}
