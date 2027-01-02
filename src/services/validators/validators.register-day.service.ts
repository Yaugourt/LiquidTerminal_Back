import { REGISTER_AT_KEY, REGISTER_DAY_LOCK, REGISTER_DAY_LOCK_TTL_S, REGISTER_DAY_TICK_MS, REGISTER_KEY, REGISTER_STALE_MS } from '../../constants/validators';
import { ValidatorRegisterDayRepository } from '../../repositories/prisma/validator-register-day.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { validatorsDailyEnabled } from '../../utils/validators-switches';
import { dayOf, dayOfRegister } from './validators.history';
import { readRegister } from './validators.register';
import { pollerCopy, redisStorage, type CopyStorage } from './validators.stores';

export interface RegisterDayDeps {
  repository: Pick<ValidatorRegisterDayRepository, 'save' | 'has'>;
  storage: Pick<CopyStorage, 'load'>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): RegisterDayDeps => ({ repository: new ValidatorRegisterDayRepository(), storage: redisStorage, lock: withDistributedLock, enabled: validatorsDailyEnabled, now: Date.now });

/**
 * The daily record of the register (`validator_register_day`): the first copy of the UTC day that the register's poller made.
 * No upstream call. Hyperliquid gives no past register: a day that is not recorded stays without a row. A look every minute,
 * which does nothing once the day is there. Never throws.
 */
export class ValidatorRegisterDayService {
  private static instance: ValidatorRegisterDayService;

  private timer: NodeJS.Timeout | null = null;
  private doneFor: string | null = null;

  constructor(private readonly deps: RegisterDayDeps = defaultDeps()) {}

  public static getInstance(): ValidatorRegisterDayService {
    if (!ValidatorRegisterDayService.instance) ValidatorRegisterDayService.instance = new ValidatorRegisterDayService();
    return ValidatorRegisterDayService.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    this.timer = startGuardedInterval('Validators register day', () => this.step(), REGISTER_DAY_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look. @returns the day it stored, or null. */
  public async step(): Promise<string | null> {
    const day = dayOf(this.deps.now());
    if (!this.deps.enabled() || this.doneFor === day) return null;
    let stored: string | null = null;
    try {
      await this.deps.lock(REGISTER_DAY_LOCK, REGISTER_DAY_LOCK_TTL_S, async () => {
        if (!(await this.deps.repository.has(day))) {
          const copy = await pollerCopy(this.deps.storage, REGISTER_AT_KEY, REGISTER_KEY, readRegister);
          // An old copy, or one of the day before, is not this day's register: the next look tries again.
          if (!copy || this.deps.now() - copy.readAt > REGISTER_STALE_MS || dayOf(copy.readAt) !== day) return;
          if (await this.deps.repository.save(dayOfRegister(copy.data, copy.readAt))) stored = day;
        }
        this.doneFor = day;
      });
    } catch (error) {
      logDeduplicator.warn('Validators: the day was not recorded, the next look tries again', { day, error: error instanceof Error ? error.message : String(error) });
    }
    return stored;
  }
}
