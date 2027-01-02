import { DAY_MS, QUEUE_MS, QUEUE_ROWS_SHOWN } from '../../constants/validators';
import type { Queue } from '../../contracts/validators/shared';
import { address, figure, hype, sumOf } from './validators.numbers';

/* HYPE leaving staking. Pure. */

export interface Withdrawal {
  address: string;
  hype: number;
  startedAt: number;
  releaseAt: number;
}

/** The explorer's list: `time` is the RELEASE (checked on 2026-12-23: nine withdrawals of nine equal to Hyperliquid's own history). */
export function readQueue(raw: unknown): Withdrawal[] {
  if (!Array.isArray(raw)) throw new Error('Unexpected queue payload');
  return (raw as { time: unknown; user: unknown; wei: unknown }[]).map((row) => {
    const releaseAt = figure(row.time, 'time');
    return { address: address(row.user, 'user'), hype: figure(row.wei, 'wei') / 1e8, startedAt: releaseAt - QUEUE_MS, releaseAt };
  });
}

const total = (rows: readonly Withdrawal[]) => ({ hype: hype(sumOf(rows, (row) => row.hype)), withdrawals: rows.length });

export function queueOf(withdrawals: readonly Withdrawal[], asOf: number, shown = QUEUE_ROWS_SHOWN): Queue {
  const waiting = withdrawals.filter(({ releaseAt }) => releaseAt > asOf).sort((a, b) => b.hype - a.hype || a.releaseAt - b.releaseAt);
  const today = Math.floor(asOf / DAY_MS) * DAY_MS;
  return {
    asOf,
    ...total(waiting),
    addresses: new Set(waiting.map((row) => row.address)).size,
    next24h: total(waiting.filter(({ releaseAt }) => releaseAt <= asOf + DAY_MS)),
    released7d: total(withdrawals.filter(({ releaseAt }) => releaseAt <= asOf && releaseAt > asOf - 7 * DAY_MS)),
    days: Array.from({ length: 8 }, (_, day) => {
      const at = today + day * DAY_MS;
      return { at, ...total(waiting.filter(({ releaseAt }) => releaseAt >= at && releaseAt < at + DAY_MS)), partial: day === 0 || day === 7 };
    }),
    rows: waiting.slice(0, shown).map((row) => ({ ...row, hype: hype(row.hype) })),
  };
}
