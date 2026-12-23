import { HYPE_TOKEN_INDEX, NAME_GROUPS, WINDOW_DAYS, WITHHELD_VALIDATORS } from '../../constants/validators';
import { VALIDATORS_REASON } from '../../contracts/validators/status';
import type { Concentration, ValidatorRef, ValidatorStatus } from '../../contracts/validators/shared';
import { address, figure, fraction, hype, shareOf, sumOf } from './validators.numbers';
import { descriptionOf, plainText, type Description } from './validators.text';

/* The register of validators (`validatorSummaries`) and what it says. Pure. */

export const WINDOWS = Object.keys(WINDOW_DAYS) as (keyof typeof WINDOW_DAYS)[];
export type Window = (typeof WINDOWS)[number];
export type PerWindow<T> = Record<Window, T>;
export const eachWindow = <T>(value: (window: Window) => T): PerWindow<T> => ({ day: value('day'), week: value('week'), month: value('month') });

export interface RegisterRow {
  /** By stake, then by address. */
  rank: number;
  ref: ValidatorRef;
  signer: string;
  description: Description | null;
  status: ValidatorStatus;
  stake: number;
  /** Of the active stake, and with those above; null outside the active group. */
  share: number | null;
  cumulative: number | null;
  commission: number;
  /** Null outside the active group: the source gives none that means anything there. */
  rates: PerWindow<number> | null;
  uptime: PerWindow<number> | null;
  group: string | null;
}
export interface Register {
  rows: RegisterRow[];
  active: RegisterRow[];
  stake: number;
  activeStake: number;
  byAddress: Map<string, RegisterRow>;
  bySigner: Map<string, RegisterRow>;
}

interface RawValidator {
  validator: unknown;
  signer: unknown;
  name: unknown;
  description: unknown;
  stake: unknown;
  isJailed: unknown;
  isActive: unknown;
  commission: unknown;
  stats: [string, { uptimeFraction: unknown; predictedApr: unknown }][];
}

/** The withheld names, and the parts of a joint one ("A x B"), so that another validator's own words do not print them either. */
const withheldNames = (raws: readonly RawValidator[]): string[] =>
  raws
    .filter(({ validator }) => WITHHELD_VALIDATORS.has(String(validator).toLowerCase()))
    .flatMap(({ name }) => [plainText(name), ...plainText(name).split(/ x /i)])
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length >= 5);

function rowOf(raw: RawValidator, hidden: readonly string[]): RegisterRow {
  const own = address(raw.validator, 'validator');
  // The one place where a withheld name and its description are dropped: nothing after this line can print them.
  const withheld = WITHHELD_VALIDATORS.has(own);
  const name = withheld ? null : plainText(raw.name);
  const words = plainText(raw.description).toLowerCase();
  const says = name !== null && !hidden.some((one) => words.includes(one));
  const status: ValidatorStatus = raw.isJailed === true ? 'jailed' : raw.isActive === true ? 'active' : 'inactive';
  const stats = new Map(raw.stats);
  const read = (field: 'uptimeFraction' | 'predictedApr') => eachWindow((window) => fraction(figure(stats.get(window)?.[field], field)));
  return {
    rank: 0,
    ref: { address: own, name: name || null, withheld },
    signer: address(raw.signer, 'signer'),
    description: says ? descriptionOf(raw.description, name) : null,
    status,
    stake: figure(raw.stake, 'stake') / 1e8,
    share: null,
    cumulative: null,
    commission: fraction(figure(raw.commission, 'commission')),
    rates: status === 'active' ? read('predictedApr') : null,
    uptime: status === 'active' ? read('uptimeFraction') : null,
    group: NAME_GROUPS.find(({ prefix }) => name?.startsWith(prefix))?.key ?? null,
  };
}

/** Throws on an answer that cannot be read. */
export function readRegister(raw: unknown): Register {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('Unexpected validatorSummaries payload');
  const raws = raw as RawValidator[];
  const hidden = withheldNames(raws);
  const rows = raws.map((row) => rowOf(row, hidden)).sort((a, b) => b.stake - a.stake || (a.ref.address < b.ref.address ? -1 : 1));
  const active = rows.filter(({ status }) => status === 'active');
  const activeStake = sumOf(active, ({ stake }) => stake);
  let above = 0;
  rows.forEach((row, index) => {
    row.rank = index + 1;
    if (row.status !== 'active') return;
    above += row.stake;
    row.share = shareOf(row.stake, activeStake);
    row.cumulative = shareOf(above, activeStake);
  });
  return { rows, active, stake: sumOf(rows, ({ stake }) => stake), activeStake, byAddress: new Map(rows.map((row) => [row.ref.address, row])), bySigner: new Map(rows.map((row) => [row.signer, row])) };
}

export const refOf = (register: Register, validator: string): ValidatorRef => register.byAddress.get(validator)?.ref ?? { address: validator, name: null, withheld: WITHHELD_VALIDATORS.has(validator) };
export const noRateReason = ({ status }: RegisterRow): string | null => (status === 'active' ? null : status === 'jailed' ? VALIDATORS_REASON.JAILED : VALIDATORS_REASON.INACTIVE);
/** Rate before commission; null when the commission takes everything. */
export const beforeCommission = (net: number, commission: number): number | null => (commission < 1 ? fraction(net / (1 - commission)) : null);

export const countsOf = ({ rows }: Register) => {
  const count = (status: ValidatorStatus): number => rows.filter((row) => row.status === status).length;
  return { registered: rows.length, active: count('active'), jailed: count('jailed'), inactive: count('inactive') };
};

/** Reward rate of the active validators, weighted by stake. */
export function weightedRates({ active, activeStake }: Register): PerWindow<{ net: number | null; beforeCommission: number | null }> {
  const weighted = (value: (row: RegisterRow) => number | null): number | null => (activeStake > 0 ? fraction(sumOf(active, (row) => (value(row) ?? 0) * row.stake) / activeStake) : null);
  return eachWindow((window) => ({ net: weighted((row) => row.rates![window]), beforeCommission: weighted((row) => beforeCommission(row.rates![window], row.commission)) }));
}

const THRESHOLDS = [
  ['third', 1 / 3],
  ['half', 1 / 2],
  ['twoThirds', 2 / 3],
] as const;
export function concentrationOf({ active, activeStake }: Register): Concentration {
  const totalOf = (rows: readonly RegisterRow[]) => {
    const stake = sumOf(rows, (row) => row.stake);
    return { validators: rows.length, hype: hype(stake), share: shareOf(stake, activeStake) };
  };
  const { validators: _ten, ...topTen } = totalOf(active.slice(0, 10));
  return {
    thresholds: THRESHOLDS.flatMap(([over, bound]) => {
      let held = 0;
      const last = active.findIndex((row) => (held += row.stake) > bound * activeStake);
      return last < 0 ? [] : [{ over, validators: last + 1, share: active[last].cumulative! }];
    }),
    topTen,
    others: totalOf(active.slice(10)),
    groups: NAME_GROUPS.map(({ key, label }) => ({ key, label, ...totalOf(active.filter((row) => row.group === key)) })).filter((group) => group.validators > 0),
    outsideGroups: totalOf(active.filter((row) => row.group === null)),
  };
}

/** Total supply of HYPE in `[spotMeta, assetCtxs]`. */
export function readSupply(raw: unknown): number {
  const [meta, contexts] = raw as [{ universe: { name: string; tokens: number[] }[] }, { coin: string; totalSupply?: string }[]];
  const pairs = new Set(meta.universe.filter(({ tokens }) => tokens[0] === HYPE_TOKEN_INDEX).map(({ name }) => name));
  const supply = figure(contexts.find(({ coin }) => pairs.has(coin))?.totalSupply, 'totalSupply');
  if (!(supply > 0)) throw new Error('totalSupply: not above zero');
  return supply;
}
