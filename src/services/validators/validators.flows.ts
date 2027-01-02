import { EVENTS_SHOWN } from '../../constants/validators';
import type { ValidatorsFlows } from '../../contracts/validators/flows';
import type { StakeEvent, ValidatorRef } from '../../contracts/validators/shared';
import { VALIDATORS_REASON } from '../../contracts/validators/status';
import { cutAddresses, flagUnread, flowWindow, inside, windowFrom } from './validators.addresses';
import { makeBlock, pageOf } from './validators.blocks';
import { earlierDay, stakeChange } from './validators.history';
import { daysPart, queueAllPart, registerPart, type ValidatorsInputs } from './validators.inputs';
import { hype } from './validators.numbers';
import { queueOf } from './validators.queue';
import { eachWindow, refOf, type Register } from './validators.register';

export const bySize = (a: StakeEvent, b: StakeEvent): number => b.hype - a.hype || b.at - a.at;
export const shownEvents = (events: readonly StakeEvent[]): StakeEvent[] => events.slice(0, EVENTS_SHOWN).map((event) => ({ ...event, hype: hype(event.hype) }));
/** The validators the rows name, once each. */
export const namedIn = (register: Register, rows: readonly StakeEvent[]): ValidatorRef[] =>
  [...new Set(rows.flatMap(({ from, to }) => [from, to]))].filter((address): address is string => address !== null).map((address) => refOf(register, address));

export function buildFlows(inputs: ValidatorsInputs): ValidatorsFlows {
  const { known } = inputs;
  const registerIn = registerPart(inputs);
  const register = inputs.register?.data as Register;
  const registerAt = inputs.register?.readAt ?? 0;
  const base = inputs.register && inputs.days ? earlierDay(inputs.days, registerAt) : null;
  const flagCut = (flag: (reason: string) => void): void => {
    flagUnread(known, flag);
    if (cutAddresses(known, 'month') > 0) flag(VALIDATORS_REASON.HISTORY_CUT);
  };
  const blocks: Omit<ValidatorsFlows, 'page'> = {
    change: makeBlock([registerIn, daysPart(inputs)], [], () => (base ? stakeChange(register, registerAt, base) : VALIDATORS_REASON.HISTORY_NOT_STARTED)),
    windows: makeBlock([known.part], [], (flag) => {
      flagCut(flag);
      return { scope: known.scope, windows: eachWindow((window) => flowWindow(known, window)) };
    }),
    queue: makeBlock([known.part], [], (flag) => {
      flagUnread(known, flag);
      if (!known.queueAgrees) flag(VALIDATORS_REASON.QUEUE_DISAGREES);
      return { scope: known.scope, ...queueOf(known.withdrawals, known.asOf) };
    }),
    queueAll: makeBlock([queueAllPart(inputs)], [], () => queueOf(inputs.queueAll!.data, inputs.queueAll!.readAt)),
    events: makeBlock([registerIn, known.part], [], (flag) => {
      flagCut(flag);
      const events = known.events.filter(inside(known, 'month')).sort(bySize);
      const count = new Map<string, number>();
      for (const { address } of events) count.set(address, (count.get(address) ?? 0) + 1);
      const busiest = [...count].sort((a, b) => b[1] - a[1])[0];
      const rows = shownEvents(events);
      return {
        scope: known.scope,
        from: windowFrom(known, 'month'),
        to: known.through,
        total: events.length,
        busiest: busiest ? { address: busiest[0], events: busiest[1] } : null,
        rows,
        validators: namedIn(register, rows),
      };
    }),
  };
  return { page: pageOf(blocks, [{ figure: 'Delegated and undelegated by every staker', reason: VALIDATORS_REASON.NO_ALL_ADDRESS_EVENTS }]), ...blocks };
}
