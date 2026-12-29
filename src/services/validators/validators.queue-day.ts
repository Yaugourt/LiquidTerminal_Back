import { VALIDATOR_QUEUE_DAY_LOCK } from '../../constants/daily-records';
import { QUEUE_STALE_MS } from '../../constants/validators';
import { validatorQueueDays, type ValidatorQueueDayRow } from '../../repositories/prisma/daily-records.repository';
import { validatorsQueueDailyEnabled } from '../../utils/validators-switches';
import { DailyRecorder } from '../daily/daily.recorder';
import type { Copy } from './validators.blocks';
import { dayOf } from './validators.history';
import { queueOf, type Withdrawal } from './validators.queue';
import { allWithdrawals } from './validators.sources';

/** The row of a day, from a copy read in it and still fresh. An empty list is a list that was not read, not a queue of zero. Pure. */
export function queueDayRow(day: string, copy: Copy<Withdrawal[]> | null, now: number): ValidatorQueueDayRow | null {
  if (!copy || now - copy.readAt > QUEUE_STALE_MS || dayOf(copy.readAt) !== day) return null;
  const { hype, withdrawals, addresses, next24h } = queueOf(copy.data, copy.readAt, 0);
  return withdrawals > 0 ? { day, queuedHype: hype, withdrawals, addresses, next24hHype: next24h.hype, readAt: copy.readAt } : null;
}

/** The HYPE waiting to leave staking, day by day, from the copy its poller keeps: the queue only ever holds 7 days. */
export const validatorQueueDaily = (): DailyRecorder<ValidatorQueueDayRow> =>
  new DailyRecorder({
    name: 'Validators queue by day',
    lockKey: VALIDATOR_QUEUE_DAY_LOCK,
    enabled: validatorsQueueDailyEnabled,
    row: async (day, now) => queueDayRow(day, await allWithdrawals(), now),
    table: validatorQueueDays,
  });
