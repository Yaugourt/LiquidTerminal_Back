import { DAY_MS, HISTORY_KEEP_MS, HISTORY_MAX_ROWS, MOVE_WITHIN_MS } from '../../constants/validators';
import type { StakeEvent } from '../../contracts/validators/shared';
import { address, figure } from './validators.numbers';

/* One staking address (`delegatorSummary`, `delegations`, `delegatorHistory`) and one validator's own address. Pure. */

/** `[time, 0 delegated or 1 undelegated, HYPE, validator]`. */
export type HistoryEvent = [number, 0 | 1, number, string];
/** `[time, 0 started or 1 released, HYPE]`. */
export type HistoryWithdrawal = [number, 0 | 1, number];

export interface AddressReading {
  readAt: number;
  undelegated: number;
  /** What the summary counts, to check the history against. */
  pending: number;
  pendingCount: number;
  /** The largest first. */
  parts: [string, number][];
  /** Oldest first; 32 days. */
  events: HistoryEvent[];
  withdrawals: HistoryWithdrawal[];
  /** The history is whole from this time on. */
  since: number;
}

interface HistoryRow {
  time: unknown;
  delta: { delegate?: { validator: unknown; amount: unknown; isUndelegate: unknown }; withdrawal?: { amount: unknown; phase: unknown } };
}

const partsOf = (raw: unknown): [string, number][] => {
  if (!Array.isArray(raw)) throw new Error('Unexpected delegations payload');
  return raw.map((row: { validator: unknown; amount: unknown }): [string, number] => [address(row.validator, 'validator'), figure(row.amount, 'amount')]).sort((a, b) => b[1] - a[1]);
};

export function readAddress(summary: unknown, delegations: unknown, history: unknown, readAt: number): AddressReading {
  const totals = summary as Record<string, unknown> | null;
  if (!totals || !Array.isArray(history)) throw new Error('Unexpected delegator payload');
  const rows = history as HistoryRow[];
  const keepFrom = readAt - HISTORY_KEEP_MS;
  const events: HistoryEvent[] = [];
  const withdrawals: HistoryWithdrawal[] = [];
  let oldest = readAt;
  for (const row of rows) {
    const time = figure(row.time, 'time');
    oldest = Math.min(oldest, time);
    if (time < keepFrom) continue;
    const { delegate, withdrawal } = row.delta;
    if (delegate) events.push([time, delegate.isUndelegate === true ? 1 : 0, figure(delegate.amount, 'amount'), address(delegate.validator, 'validator')]);
    if (withdrawal) withdrawals.push([time, withdrawal.phase === 'finalized' ? 1 : 0, figure(withdrawal.amount, 'amount')]);
  }
  return {
    readAt,
    undelegated: figure(totals.undelegated, 'undelegated'),
    pending: figure(totals.totalPendingWithdrawal, 'totalPendingWithdrawal'),
    pendingCount: figure(totals.nPendingWithdrawals, 'nPendingWithdrawals'),
    parts: partsOf(delegations),
    // Of one instant, what left first: a redelegation in one block is a move.
    events: events.sort((a, b) => a[0] - b[0] || b[1] - a[1]),
    withdrawals: withdrawals.sort((a, b) => a[0] - b[0]),
    // As many rows as the source answers at most: what is older is not there.
    since: rows.length >= HISTORY_MAX_ROWS ? Math.max(keepFrom, oldest) : keepFrom,
  };
}

export const delegatedOf = (reading: AddressReading): number => reading.parts.reduce((sum, [, amount]) => sum + amount, 0);

/** Under this many HYPE a remainder is the rounding of the source's eight decimals. */
const DUST = 5e-8;

/**
 * The events of ONE address with its moves put together: each delegation takes from the undelegations of the 24 hours before
 * it, from another validator, oldest first, by amount. What is matched is one row "from A to B", dated by the delegation;
 * what is not keeps its own row. Every HYPE of the source is in exactly one row, or in one move for its two sides.
 */
export function withMoves(who: string, events: readonly HistoryEvent[]): StakeEvent[] {
  const out: StakeEvent[] = [];
  const left: { at: number; from: string; whole: number; rest: number }[] = [];
  // Of one instant, the validator that also lost the most is served first: it is the one that can match the fewest others.
  const lost = new Map<string, number>();
  for (const [at, kind, amount, validator] of events) if (kind === 1) lost.set(`${at}:${validator}`, (lost.get(`${at}:${validator}`) ?? 0) + amount);
  const ordered = [...events].sort((a, b) => a[0] - b[0] || b[1] - a[1] || (lost.get(`${b[0]}:${b[3]}`) ?? 0) - (lost.get(`${a[0]}:${a[3]}`) ?? 0));
  for (const [at, kind, amount, validator] of ordered) {
    if (kind === 1) {
      left.push({ at, from: validator, whole: amount, rest: amount });
      continue;
    }
    let rest = amount;
    for (const source of left) {
      if (rest <= DUST) break;
      if (source.rest <= DUST || source.from === validator || at - source.at > MOVE_WITHIN_MS) continue;
      const moved = Math.min(rest, source.rest);
      source.rest -= moved;
      rest -= moved;
      out.push({ at, kind: 'moved', address: who, hype: moved, from: source.from, to: validator, startedAt: source.at, rest: false });
    }
    if (rest > DUST) out.push({ at, kind: 'delegated', address: who, hype: rest, from: null, to: validator, startedAt: null, rest: rest < amount - DUST });
  }
  for (const { at, from, whole, rest } of left) {
    if (rest > DUST) out.push({ at, kind: 'undelegated', address: who, hype: rest, from, to: null, startedAt: null, rest: rest < whole - DUST });
  }
  return out;
}

export interface Rewards {
  readAt: number;
  hype: number;
  lines: number;
  from: number;
  to: number;
}
export interface OwnReading {
  readAt: number;
  own: number;
  /** Commission lines of 30 days; null until read. `lines` 0: none. */
  rewards: Rewards | null;
}
export const readOwn = (validator: string, delegations: unknown): number => partsOf(delegations).reduce((sum, [to, amount]) => (to === validator ? sum + amount : sum), 0);

export function readRewards(raw: unknown, readAt: number): Rewards {
  if (!Array.isArray(raw)) throw new Error('Unexpected delegatorRewards payload');
  const lines = (raw as { time: unknown; source: unknown; totalAmount: unknown }[])
    .filter(({ source }) => source === 'commission')
    .map(({ time, totalAmount }) => ({ at: figure(time, 'time'), hype: figure(totalAmount, 'totalAmount') }))
    .filter(({ at }) => at > readAt - 30 * DAY_MS && at <= readAt);
  const times = lines.map(({ at }) => at);
  return { readAt, hype: lines.reduce((sum, line) => sum + line.hype, 0), lines: lines.length, from: lines.length ? Math.min(...times) : readAt - 30 * DAY_MS, to: lines.length ? Math.max(...times) : readAt };
}
