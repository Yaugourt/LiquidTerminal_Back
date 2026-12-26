import { ADDRESS_STALE_MS, DAY_MS, HOUR_MS, QUEUE_MS, READING_KEEP_MS, WINDOW_DAYS } from '../../constants/validators';
import type { FlowWindow } from '../../contracts/validators/flows';
import type { Scope, StakeEvent } from '../../contracts/validators/shared';
import { VALIDATORS_REASON } from '../../contracts/validators/status';
import { absent, type Part } from './validators.blocks';
import { hype, sumOf } from './validators.numbers';
import { delegatedOf, withMoves, type AddressReading } from './validators.reading';
import type { Withdrawal } from './validators.queue';
import type { Window } from './validators.register';

/* The addresses read one by one, taken together. Pure. */

export interface AddressList {
  listedAt: number;
  addresses: readonly string[];
}
export interface KnownAddress extends AddressReading {
  address: string;
  delegated: number;
}
export interface Known {
  scope: Scope;
  /** The largest first, by what each delegates today. */
  rows: KnownAddress[];
  part: Part;
  delegated: number;
  /** Up to when every address was read: the end of the windows. */
  through: number;
  /** When the last of them was read: the time of the queue. */
  asOf: number;
  /** 31 days, moves put together. */
  events: StakeEvent[];
  withdrawals: Withdrawal[];
  queueAgrees: boolean;
}

/** The withdrawals still waiting when the address was read, by its history. */
const waitingAt = ({ withdrawals, readAt }: AddressReading) => withdrawals.filter(([at, phase]) => phase === 0 && at + QUEUE_MS > readAt);

export function knownOf(list: AddressList, readings: ReadonlyMap<string, AddressReading>, now: number): Known {
  const rows = list.addresses
    .flatMap((address): KnownAddress[] => {
      const reading = readings.get(address);
      return reading && now - reading.readAt <= READING_KEEP_MS ? [{ ...reading, address, delegated: delegatedOf(reading) }] : [];
    })
    .sort((a, b) => b.delegated - a.delegated || (a.address < b.address ? -1 : 1));
  const times = rows.map(({ readAt }) => readAt);
  const through = Math.min(...times);
  const asOf = Math.max(...times);
  const stale = rows.length > 0 && now - through > ADDRESS_STALE_MS;
  const reasons = [...(stale ? [VALIDATORS_REASON.COPY_STALE] : [])];
  return {
    scope: { read: rows.length, addresses: list.addresses.length, listedAt: list.listedAt },
    rows,
    part: rows.length === 0 ? absent(VALIDATORS_REASON.ADDRESSES_NO_DATA) : { present: true, times: [through, asOf], stale, reasons },
    delegated: sumOf(rows, (row) => row.delegated),
    through,
    asOf,
    events: rows.flatMap((row) => withMoves(row.address, row.events)),
    withdrawals: rows.flatMap((row) => row.withdrawals.flatMap(([at, phase, amount]) => (phase === 0 ? [{ address: row.address, hype: amount, startedAt: at, releaseAt: at + QUEUE_MS }] : []))),
    queueAgrees: rows.every((row) => {
      const waiting = waitingAt(row);
      return waiting.length === row.pendingCount && Math.abs(sumOf(waiting, ([, , amount]) => amount) - row.pending) < 0.01;
    }),
  };
}

/** Says in a block that some addresses are not read yet. */
export const flagUnread = ({ scope }: Known, flag: (reason: string) => void): void => {
  if (scope.read < scope.addresses) flag(VALIDATORS_REASON.ADDRESSES_INCOMPLETE);
};

export const windowFrom = (known: Known, window: Window): number => known.through - WINDOW_DAYS[window] * DAY_MS;
export const inside = (known: Known, window: Window) => {
  const from = windowFrom(known, window);
  return ({ at }: { at: number }): boolean => at > from && at <= known.through;
};
/** Addresses whose history does not reach the start of the window. */
export const cutAddresses = (known: Known, window: Window): number => known.rows.filter(({ since }) => since > windowFrom(known, window)).length;

export function flowWindow(known: Known, window: Window): FlowWindow {
  const within = inside(known, window);
  const events = known.events.filter(within);
  const of = (kind: StakeEvent['kind']) => events.filter((event) => event.kind === kind);
  // Moves included: the events as the source gives them.
  const raw = known.rows.flatMap((row) => row.events.map(([at, kind, amount]) => ({ at, kind, amount, address: row.address }))).filter(within);
  const side = (kind: 0 | 1, name: StakeEvent['kind']) => {
    const all = raw.filter((event) => event.kind === kind);
    return { hype: hype(sumOf(of(name), (event) => event.hype)), inAllHype: hype(sumOf(all, (event) => event.amount)), addresses: new Set(all.map((event) => event.address)).size };
  };
  const delegated = side(0, 'delegated');
  const undelegated = side(1, 'undelegated');
  const moved = of('moved');
  const from = windowFrom(known, window);
  const step = window === 'day' ? HOUR_MS : DAY_MS;
  const buckets: FlowWindow['buckets'] = [];
  for (let at = Math.floor(from / step) * step; at <= known.through; at += step) buckets.push({ at, delegatedHype: 0, undelegatedHype: 0, movedHype: 0, partial: at < from || at + step > known.through });
  for (const event of events) buckets[Math.floor((event.at - buckets[0].at) / step)][`${event.kind}Hype`] += event.hype;
  for (const bucket of buckets) for (const kind of ['delegated', 'undelegated', 'moved'] as const) bucket[`${kind}Hype`] = hype(bucket[`${kind}Hype`]);
  return {
    from,
    to: known.through,
    delegated,
    undelegated,
    moved: { hype: hype(sumOf(moved, (event) => event.hype)), moves: moved.length, addresses: new Set(moved.map((event) => event.address)).size },
    netHype: hype(delegated.hype - undelegated.hype),
    cutAddresses: cutAddresses(known, window),
    step: window === 'day' ? 'hour' : 'day',
    buckets,
  };
}
