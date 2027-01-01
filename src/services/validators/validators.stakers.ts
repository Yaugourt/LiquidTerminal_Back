import { NEAR_TIER, RANKING_TOLERANCE, SIZE_POWERS, STAKING_TIERS, TOP_COUNTS_ALL, TOP_COUNTS_KNOWN } from '../../constants/validators';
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

/** The bounds of the steps: 0, 1, 1.259, 1.585... 10... 1,000,000, and no last bound. Four figures, the powers of ten exact. */
const SIZE_BOUNDS: readonly number[] = [0, ...Array.from({ length: (SIZE_POWERS.to - SIZE_POWERS.from) * SIZE_POWERS.steps + 1 }, (_, step) => Number((10 ** (SIZE_POWERS.from + step / SIZE_POWERS.steps)).toPrecision(4)))];

/** Every staker by what it delegates: the steps, and who stands just under and just over each tier. One pass over the list (about 50,000 rows). */
export function stakersBySize(rows: Ranking) {
  const steps = SIZE_BOUNDS.map((fromHype, index) => ({ fromHype, toHype: SIZE_BOUNDS[index + 1] ?? null, addresses: 0, hype: 0 }));
  const near = STAKING_TIERS.map(({ key, label, above }) => ({ key, label, aboveHype: above, withinHype: above * NEAR_TIER, under: 0, exact: 0, over: 0 }));
  for (const { amount } of rows) {
    // The step whose lower bound is the last one strictly under the amount.
    let index = steps.length - 1;
    while (index > 0 && amount <= steps[index].fromHype) index -= 1;
    steps[index].addresses += 1;
    steps[index].hype += amount;
    for (const tier of near) {
      if (amount === tier.aboveHype) tier.exact += 1;
      else if (amount > tier.aboveHype && amount <= tier.aboveHype + tier.withinHype) tier.over += 1;
      else if (amount < tier.aboveHype && amount >= tier.aboveHype - tier.withinHype) tier.under += 1;
    }
  }
  return { steps: steps.map((step) => ({ ...step, hype: hype(step.hype) })), near };
}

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
    sizes: makeBlock([registerIn, rankingPart(inputs)], [], () => {
      if (!agrees) return VALIDATORS_REASON.RANKING_DISAGREES;
      const { readAt, data } = ranking!;
      return { writtenAt: readAt, stakers: data.length, ...stakersBySize(data) };
    }),
  };
  return { page: pageOf(blocks, [{ figure: 'Stakers of each validator, over all stakers', reason: VALIDATORS_REASON.NO_DELEGATOR_INDEX }]), ...blocks };
}
