import { HyperEvmClient } from '../../clients/hyperevm/hyperevm.client';
import { RESERVE_DAY_LOCK, RESERVE_DAY_LOCK_TTL_S, RESERVE_DAY_TICK_MS, RESERVE_DAY_WINDOW_MS, USDC_DECIMALS } from '../../constants/stable';
import { StableReserveDayRepository } from '../../repositories/prisma/stable-reserve-day.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { reserveDailyEnabled } from '../../utils/stable-switches';
import { dayOf, msOfDay } from './stable.numbers';
import { RESERVE_CALLS, units } from './stable.supply';

export interface ReserveDayDeps {
  repository: Pick<StableReserveDayRepository, 'save' | 'has'>;
  evm: Pick<HyperEvmClient, 'readContracts'>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): ReserveDayDeps => ({ repository: new StableReserveDayRepository(), evm: HyperEvmClient.getInstance(), lock: withDistributedLock, enabled: reserveDailyEnabled, now: Date.now });

/**
 * The daily record of the USDC reserve (`stable_reserve_day`): its balances at 00:00 UTC, one HyperEVM call a day. The public
 * node keeps no past balance, so a day that is not recorded is lost: it stays without a row.
 *
 * A look every minute; it does something only in the first hour of a UTC day that has no row yet. Never throws.
 */
export class StableReserveDayService {
  private static instance: StableReserveDayService;

  private timer: NodeJS.Timeout | null = null;
  private doneFor: string | null = null;

  constructor(private readonly deps: ReserveDayDeps = defaultDeps()) {}

  public static getInstance(): StableReserveDayService {
    if (!StableReserveDayService.instance) StableReserveDayService.instance = new StableReserveDayService();
    return StableReserveDayService.instance;
  }

  public startPolling(): void {
    if (this.timer) return;
    if (!this.deps.enabled()) {
      logDeduplicator.info('USDC reserve: the daily record is switched off');
      return;
    }
    this.timer = startGuardedInterval('USDC reserve day', () => this.step(), RESERVE_DAY_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look. @returns the day it stored, or null. */
  public async step(): Promise<string | null> {
    const now = this.deps.now();
    const day = dayOf(now);
    if (!this.deps.enabled() || this.doneFor === day || now - msOfDay(day) >= RESERVE_DAY_WINDOW_MS) return null;
    let stored: string | null = null;
    try {
      await this.deps.lock(RESERVE_DAY_LOCK, RESERVE_DAY_LOCK_TTL_S, async () => {
        if (!(await this.deps.repository.has(day))) stored = await this.record(day);
        this.doneFor = day;
      });
    } catch (error) {
      logDeduplicator.warn('USDC reserve: the day was not recorded, the next look tries again', { day, error: error instanceof Error ? error.message : String(error) });
    }
    return stored;
  }

  private async record(day: string): Promise<string | null> {
    const readAt = this.deps.now();
    const { block, values } = await this.deps.evm.readContracts(RESERVE_CALLS);
    // A node that is behind answers with a block of the day before: not this day's balance.
    if (dayOf(block.at) !== day) throw new Error('The block read is not of this day');
    const [treasury, linkedContract, usdcSupply] = values.map((value) => units(value, USDC_DECIMALS));
    if (!(treasury + linkedContract > 0)) throw new Error('The USDC reserve reads zero');
    const written = await this.deps.repository.save({ day, treasury, linkedContract, usdcSupply, blockNumber: block.number, blockAt: block.at, readAt });
    if (written) logDeduplicator.info('USDC reserve: a day was recorded', { day, block: block.number });
    return written ? day : null;
  }
}
