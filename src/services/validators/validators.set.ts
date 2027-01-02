import { COMMISSION_CLASSES } from '../../constants/validators';
import type { ValidatorsSet } from '../../contracts/validators/set';
import { VALIDATORS_REASON } from '../../contracts/validators/status';
import { makeBlock, pageOf } from './validators.blocks';
import { ownOf, ownPart, registerPart, type ValidatorsInputs } from './validators.inputs';
import { fraction, highest, hype, lowest, median, shareOf, sumOf } from './validators.numbers';
import { concentrationOf, countsOf, eachWindow, noRateReason, weightedRates, type Register } from './validators.register';

const orNull = (value: number | null, format: (value: number) => number): number | null => (value === null ? null : format(value));

export function buildSet(inputs: ValidatorsInputs): ValidatorsSet {
  const registerIn = registerPart(inputs);
  const register = inputs.register?.data as Register;
  const blocks: Omit<ValidatorsSet, 'page'> = {
    glance: makeBlock([registerIn], [], () => {
      const { active, activeStake } = register;
      const stakes = active.map((row) => row.stake);
      const commissions = active.map((row) => row.commission);
      const weighted = weightedRates(register);
      return {
        counts: countsOf(register),
        activeHype: hype(activeStake),
        largestHype: orNull(highest(stakes), hype),
        medianHype: orNull(median(stakes), hype),
        smallestHype: orNull(lowest(stakes), hype),
        commission: { median: orNull(median(commissions), fraction), weighted: shareOf(sumOf(active, (row) => row.commission * row.stake), activeStake), lowest: lowest(commissions), highest: highest(commissions) },
        rates: eachWindow((window) => {
          const rates = active.map((row) => row.rates![window]);
          return { ...weighted[window], lowest: lowest(rates), highest: highest(rates) };
        }),
        uptime: eachWindow((window) => {
          const uptimes = active.map((row) => row.uptime![window]);
          return { under100: uptimes.filter((uptime) => uptime < 1).length, lowest: lowest(uptimes) };
        }),
      };
    }),
    concentration: makeBlock([registerIn], [], () => concentrationOf(register)),
    table: makeBlock([registerIn], [inputs.register ? ownPart(inputs, register.rows) : registerIn], (flag) => ({
      rows: register.rows.map((row) => {
        const own = ownOf(inputs, row);
        if (!own) flag(VALIDATORS_REASON.OWN_NO_DATA);
        return {
          rank: row.rank,
          validator: row.ref,
          signer: row.signer,
          status: row.status,
          noRateReason: noRateReason(row),
          hype: hype(row.stake),
          share: row.share,
          cumulative: row.cumulative,
          commission: row.commission,
          rates: row.rates,
          uptime: row.uptime,
          ownHype: own && hype(own.own),
          group: row.group,
        };
      }),
    })),
    commissions: makeBlock([registerIn], [], () => ({
      classes: COMMISSION_CLASSES.map(({ key, upTo }, index) => {
        const over = index === 0 ? -1 : COMMISSION_CLASSES[index - 1].upTo;
        const rows = register.active.filter(({ commission }) => commission > over && commission <= upTo);
        return {
          key,
          validators: rows.length,
          hype: hype(sumOf(rows, (row) => row.stake)),
          rates:
            rows.length === 0
              ? null
              : eachWindow((window) => {
                  const rates = rows.map((row) => row.rates![window]);
                  return { lowest: Math.min(...rates), highest: Math.max(...rates) };
                }),
        };
      }),
    })),
  };
  return {
    page: pageOf(blocks, [
      { figure: 'Active stake by the hour', reason: VALIDATORS_REASON.DAILY_ONLY },
      { figure: 'Stakers of each validator, over all stakers', reason: VALIDATORS_REASON.NO_DELEGATOR_INDEX },
    ]),
    ...blocks,
  };
}
