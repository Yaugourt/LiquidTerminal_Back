import { RANKING_TOLERANCE, STAKING_TIERS, TOP_COUNTS_ALL, TOP_COUNTS_KNOWN } from '../../constants/validators';
import type { ValidatorsStakers } from '../../contracts/validators/stakers';
import { VALIDATORS_REASON } from '../../contracts/validators/status';
import { flagUnread } from './validators.addresses';
import { makeBlock, pageOf } from './validators.blocks';
import { rankingPart, registerPart, type Ranking, type ValidatorsInputs } from './validators.inputs';
import { fraction, hype, median, shareOf, sumOf } from './validators.numbers';
import { toActive } from './validators.overview';
import type { Register } from './validators.register';

const tierOf = (amount: number) => STAKING_TIERS.find(({ above }) => amount > above)?.key ?? null;
/** The tiers that a list of the largest addresses can count; under them it says nothing. */
const COUNTED_IN_KNOWN: ReadonlySet<string> = new Set(['diamond', 'platinum']);
const amounts = (rows: Ranking) => ({ addresses: rows.length, hype: hype(sumOf(rows, (row) => row.amount)) });

/** Does the list of all stakers add up to the stake of the register? */
export const rankingGap = (ranking: Ranking, register: Register): number => (sumOf(ranking, (row) => row.amount) - register.stake) / register.stake;
export const rankingAgrees = (ranking: Ranking, register: Register): boolean => Math.abs(rankingGap(ranking, register)) <= RANKING_TOLERANCE;

export function buildStakers(inputs: ValidatorsInputs): ValidatorsStakers {
  const { known, ranking } = inputs;
  const registerIn = registerPart(inputs);
  const register = inputs.register?.data as Register;
  const agrees = Boolean(inputs.register && ranking && rankingAgrees(ranking.data, register));
  const top = (counts: readonly number[], values: readonly number[], whole: number) =>
    counts
      .filter((count) => count <= values.length)
      .map((count) => {
        const held = sumOf(values.slice(0, count), (value) => value);
        return { top: count, hype: hype(held), share: shareOf(held, whole) };
      });
  const blocks: Omit<ValidatorsStakers, 'page'> = {
    glance: makeBlock([registerIn, known.part], [], (flag) => {
      flagUnread(known, flag);
      const first = known.rows[0];
      return {
        scope: known.scope,
        delegatedHype: hype(known.delegated),
        shareOfActive: shareOf(toActive(known, register), register.activeStake),
        undelegatedHype: hype(sumOf(known.rows, (row) => row.undelegated)),
        largest: first ? { address: first.address, hype: hype(first.delegated), share: shareOf(first.delegated, known.delegated), validators: first.parts.length } : null,
        top: top(TOP_COUNTS_KNOWN, known.rows.map((row) => row.delegated), known.delegated),
      };
    }),
    list: makeBlock([known.part], [], (flag) => {
      flagUnread(known, flag);
      let above = 0;
      return {
        scope: known.scope,
        rows: known.rows.map((row, index) => {
          above += row.delegated;
          return { rank: index + 1, address: row.address, hype: hype(row.delegated), share: shareOf(row.delegated, known.delegated), cumulative: shareOf(above, known.delegated), validators: row.parts.length, tier: tierOf(row.delegated) };
        }),
      };
    }),
    backing: makeBlock([registerIn, known.part], [], (flag) => {
      flagUnread(known, flag);
      const rows = register.active
        .map((row) => {
          const from = known.rows.flatMap(({ parts }) => parts.filter(([validator]) => validator === row.ref.address).map(([, amount]) => amount));
          const held = sumOf(from, (amount) => amount);
          return { validator: row.ref, hype: hype(held), shareOfActive: shareOf(held, register.activeStake), shareOfItsStake: shareOf(held, row.stake), addresses: from.length };
        })
        .sort((a, b) => b.hype - a.hype);
      return { scope: known.scope, active: register.active.length, overHalf: rows.filter((row) => (row.shareOfItsStake ?? 0) > 0.5).length, rows };
    }),
    tiers: makeBlock([known.part], [rankingPart(inputs)], (flag) => {
      flagUnread(known, flag);
      if (ranking && !agrees) flag(VALIDATORS_REASON.RANKING_DISAGREES);
      return {
        rows: STAKING_TIERS.map(({ key, label, above, discount }) => ({
          key,
          label,
          aboveHype: above,
          discount,
          known: COUNTED_IN_KNOWN.has(key) ? known.rows.filter((row) => tierOf(row.delegated) === key).length : null,
          all: agrees ? amounts(ranking!.data.filter((row) => tierOf(row.amount) === key)) : null,
        })),
      };
    }),
    all: makeBlock([registerIn, rankingPart(inputs)], [], () => {
      if (!agrees) return VALIDATORS_REASON.RANKING_DISAGREES;
      const { readAt, data } = ranking!;
      const whole = sumOf(data, (row) => row.amount);
      return {
        writtenAt: readAt,
        stakers: data.length,
        hype: hype(whole),
        meanHype: hype(whole / data.length),
        medianHype: hype(median(data.map((row) => row.amount)) ?? 0),
        gapWithRegister: fraction(rankingGap(data, register)),
        underLowestTier: amounts(data.filter((row) => tierOf(row.amount) === null)),
        top: top(TOP_COUNTS_ALL, data.map((row) => row.amount), whole),
      };
    }),
  };
  return { page: pageOf(blocks, [{ figure: 'Stakers of each validator, over all stakers', reason: VALIDATORS_REASON.NO_DELEGATOR_INDEX }]), ...blocks };
}
