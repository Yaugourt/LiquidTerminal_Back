import { CHANGE_DAYS, DAY_MS } from '../../constants/validators';
import type { StatusChange, ValidatorStatus } from '../../contracts/validators/shared';
import { hype, sumOf } from './validators.numbers';
import { refOf, type Register } from './validators.register';

/* The stored days of the register (`validator_register_day`). Pure. */

export interface DayRow {
  validator: string;
  stake: number;
  status: ValidatorStatus;
  commission: number;
}
export interface RegisterDay {
  /** `YYYY-MM-DD`, UTC. */
  day: string;
  readAt: number;
  rows: DayRow[];
}

export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const dayOfRegister = (register: Register, readAt: number): RegisterDay => ({
  day: dayOf(readAt),
  readAt,
  rows: register.rows.map((row) => ({ validator: row.ref.address, stake: row.stake, status: row.status, commission: row.commission })),
});

/** The day a change is measured from: the oldest stored one of the last 30 days, of an earlier UTC day than the register. */
export const earlierDay = (days: readonly RegisterDay[], registerAt: number): RegisterDay | null =>
  days.find(({ day, readAt }) => readAt >= registerAt - (CHANGE_DAYS + 1) * DAY_MS && day < dayOf(registerAt)) ?? null;

export function stakeChange(register: Register, registerAt: number, base: RegisterDay) {
  const before = new Map(base.rows.map((row) => [row.validator, row.stake]));
  const all = new Set([...register.byAddress.keys(), ...before.keys()]);
  const rows = [...all]
    .map((validator) => {
      const was = before.get(validator) ?? null;
      const is = register.byAddress.get(validator)?.stake ?? null;
      return { validator: refOf(register, validator), changeHype: hype((is ?? 0) - (was ?? 0)), beforeHype: was === null ? null : hype(was), afterHype: is === null ? null : hype(is) };
    })
    .sort((a, b) => Math.abs(b.changeHype) - Math.abs(a.changeHype) || (a.validator.address < b.validator.address ? -1 : 1));
  return {
    from: base.readAt,
    to: registerAt,
    changeHype: hype(register.stake - sumOf(base.rows, (row) => row.stake)),
    rose: rows.filter((row) => row.changeHype > 0).length,
    fell: rows.filter((row) => row.changeHype < 0).length,
    unchanged: rows.filter((row) => row.changeHype === 0).length,
    rows,
  };
}

export function groupChanges(register: Register, registerAt: number, base: RegisterDay) {
  const was = new Set(base.rows.filter((row) => row.status === 'active').map((row) => row.validator));
  const is = new Set(register.active.map((row) => row.ref.address));
  const refs = (addresses: string[]) => addresses.map((address) => refOf(register, address));
  return { from: base.readAt, to: registerAt, entered: refs([...is].filter((address) => !was.has(address))), left: refs([...was].filter((address) => !is.has(address))) };
}

/** Every status that differs between two stored days that follow each other, newest first. */
export function statusChanges(register: Register, days: readonly RegisterDay[]): StatusChange[] {
  const out: StatusChange[] = [];
  for (let i = 1; i < days.length; i++) {
    const before = new Map(days[i - 1].rows.map((row) => [row.validator, row.status]));
    const after = new Map(days[i].rows.map((row) => [row.validator, row.status]));
    for (const validator of new Set([...before.keys(), ...after.keys()])) {
      const from = before.get(validator) ?? null;
      const to = after.get(validator) ?? null;
      if (from !== to) out.push({ validator: refOf(register, validator), after: days[i - 1].readAt, seenAt: days[i].readAt, from, to });
    }
  }
  return out.reverse();
}

export const stakeHistory = (register: Register, days: readonly RegisterDay[]) => ({
  since: days[0].readAt,
  points: days.map(({ readAt, rows }) => {
    const count = (status: ValidatorStatus): number => rows.filter((row) => row.status === status).length;
    return {
      at: readAt,
      hype: hype(sumOf(rows, (row) => row.stake)),
      activeHype: hype(sumOf(rows, (row) => (row.status === 'active' ? row.stake : 0))),
      active: count('active'),
      jailed: count('jailed'),
      inactive: count('inactive'),
    };
  }),
  statusChanges: statusChanges(register, days),
});
