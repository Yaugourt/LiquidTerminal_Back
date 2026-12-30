import { LARGEST_SHOWN } from '../../constants/validators';
import type { ValidatorsOverview } from '../../contracts/validators/overview';
import { VALIDATORS_REASON } from '../../contracts/validators/status';
import { flagUnread, type Known } from './validators.addresses';
import { makeBlock, pageOf } from './validators.blocks';
import { concentrationByDay, earlierDay, groupChanges, stakeHistory } from './validators.history';
import { allDays, daysPart, queueAllPart, registerPart, supplyPart, type ValidatorsInputs } from './validators.inputs';
import { fraction, hype, median, shareOf, sumOf } from './validators.numbers';
import { queueOf } from './validators.queue';
import { concentrationOf, countsOf, weightedRates, type Register } from './validators.register';

/** What the addresses read delegate to active validators. */
export const toActive = (known: Known, register: Register): number =>
  sumOf(known.rows, (row) => sumOf(row.parts, ([validator, amount]) => (register.byAddress.get(validator)?.status === 'active' ? amount : 0)));

export function buildOverview(inputs: ValidatorsInputs): ValidatorsOverview {
  const { known } = inputs;
  const registerIn = registerPart(inputs);
  const register = inputs.register?.data as Register;
  const registerAt = inputs.register?.readAt ?? 0;
  const base = inputs.register && inputs.days ? earlierDay(inputs.days, registerAt) : null;
  const blocks: Omit<ValidatorsOverview, 'page'> = {
    glance: makeBlock([registerIn], [supplyPart(inputs)], () => {
      const middle = median(register.active.map((row) => row.commission));
      return {
        stakedHype: hype(register.stake),
        totalSupply: inputs.supply && hype(inputs.supply.data),
        shareOfSupply: inputs.supply && shareOf(register.stake, inputs.supply.data),
        activeHype: hype(register.activeStake),
        notActiveHype: hype(register.stake - register.activeStake),
        rates: weightedRates(register),
        medianCommission: middle === null ? null : fraction(middle),
        counts: countsOf(register),
      };
    }),
    largest: makeBlock([registerIn], [], () => ({
      rows: register.active.slice(0, LARGEST_SHOWN).map((row) => ({ rank: row.rank, validator: row.ref, hype: hype(row.stake), share: row.share!, cumulative: row.cumulative!, commission: row.commission })),
    })),
    concentration: makeBlock([registerIn], [], () => concentrationOf(register)),
    known: makeBlock([registerIn, known.part], [], (flag) => {
      flagUnread(known, flag);
      if (!known.queueAgrees) flag(VALIDATORS_REASON.QUEUE_DISAGREES);
      const active = toActive(known, register);
      const waiting = queueOf(known.withdrawals, known.asOf);
      return { scope: known.scope, activeHype: hype(active), shareOfActive: shareOf(active, register.activeStake), waitingHype: waiting.hype, waitingAddresses: waiting.addresses };
    }),
    queue: makeBlock([queueAllPart(inputs)], [], () => {
      const { asOf, hype: waiting, withdrawals, addresses, next24h } = queueOf(inputs.queueAll!.data, inputs.queueAll!.readAt, 0);
      return { asOf, hype: waiting, withdrawals, addresses, next24h };
    }),
    outside: makeBlock([registerIn], [], () => ({
      rows: register.rows.filter((row) => row.status !== 'active').map((row) => ({ rank: row.rank, validator: row.ref, status: row.status, hype: hype(row.stake), commission: row.commission })),
    })),
    changes: makeBlock([registerIn, daysPart(inputs)], [], () => (base ? groupChanges(register, registerAt, base) : VALIDATORS_REASON.HISTORY_NOT_STARTED)),
    history: makeBlock([registerIn, daysPart(inputs)], [], (flag) => stakeHistory(register, allDays(inputs, flag), inputs.days!)),
    concentrationByDay: makeBlock([registerIn, daysPart(inputs)], [], (flag) => concentrationByDay(register, allDays(inputs, flag))),
  };
  return { page: pageOf(blocks, [{ figure: 'Staked HYPE by the hour', reason: VALIDATORS_REASON.DAILY_ONLY }]), ...blocks };
}
