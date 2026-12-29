import { DOCUMENTED } from '../../constants/validators';
import { VALIDATORS_REASON } from '../../contracts/validators/status';
import type { ValidatorPage } from '../../contracts/validators/validator';
import { cutAddresses, flagUnread, inside, windowFrom } from './validators.addresses';
import { makeBlock, pageOf } from './validators.blocks';
import { bySize, namedIn, shownEvents } from './validators.flows';
import { earlierDay } from './validators.history';
import { allDays, daysPart, ownOf, ownPart, registerPart, type ValidatorsInputs } from './validators.inputs';
import { fraction, hype, median, shareOf, sumOf } from './validators.numbers';
import type { Rewards } from './validators.reading';
import { beforeCommission, concentrationOf, eachWindow, noRateReason, type Register, type RegisterRow } from './validators.register';

export type AskedAs = 'validator' | 'signer' | 'default';

/** Why there is no commission to show, when there is none. */
function noCommissionReason(row: RegisterRow, rewards: Rewards | null): string | null {
  if (rewards && rewards.lines > 0) return null;
  if (row.status === 'jailed') return VALIDATORS_REASON.JAILED;
  if (row.commission === 0) return VALIDATORS_REASON.ZERO_COMMISSION;
  return rewards ? VALIDATORS_REASON.NO_COMMISSION_LINE : VALIDATORS_REASON.OWN_NO_DATA;
}

export function buildValidator(inputs: ValidatorsInputs & { register: NonNullable<ValidatorsInputs['register']> }, row: RegisterRow, askedAs: AskedAs): ValidatorPage {
  const { known, days } = inputs;
  const { data: register, readAt: registerAt }: { data: Register; readAt: number } = inputs.register;
  const registerIn = registerPart(inputs);
  const own = ownOf(inputs, row);
  const ownIn = ownPart(inputs, [row]);
  const base = days && earlierDay(days, registerAt);
  const { address } = row.ref;
  const blocks: Omit<ValidatorPage, 'page'> = {
    identity: makeBlock([registerIn], [], () => ({ validator: row.ref, signer: row.signer, status: row.status, askedAs })),
    glance: makeBlock([registerIn], [ownIn], (flag) => {
      const before = base?.rows.find(({ validator }) => validator === address);
      const changeReason = !base ? VALIDATORS_REASON.HISTORY_NOT_STARTED : before ? null : VALIDATORS_REASON.NOT_IN_EARLIER_REGISTER;
      if (!base) flag(days ? VALIDATORS_REASON.HISTORY_NOT_STARTED : VALIDATORS_REASON.HISTORY_NO_DATA);
      const last = register.active[register.active.length - 1];
      const middle = median(register.active.map(({ commission }) => commission));
      const rewards = own?.rewards ?? null;
      const why = noCommissionReason(row, rewards);
      return {
        hype: hype(row.stake),
        rank: row.rank,
        registered: register.rows.length,
        change: base && before ? { from: base.readAt, hype: hype(row.stake - before.stake) } : null,
        changeReason,
        noRateReason: noRateReason(row),
        share: row.share,
        cumulative: row.cumulative,
        againstLastActive: last ? { hype: hype(row.stake - last.stake), rank: last.rank } : null,
        commission: row.commission,
        againstMedian: middle === null ? null : fraction(row.commission - middle),
        commissionEarned: why === null && rewards ? { hype: hype(rewards.hype), lines: rewards.lines, from: rewards.from, to: rewards.to, readAt: rewards.readAt } : null,
        commissionEarnedReason: why,
        rates: row.rates && eachWindow((window) => ({ net: row.rates![window], beforeCommission: beforeCommission(row.rates![window], row.commission) })),
        uptime: row.uptime,
      };
    }),
    own: makeBlock([registerIn, ownIn], [], () => ({
      hype: hype(own!.own),
      shareOfItsStake: shareOf(own!.own, row.stake),
      minimumHype: DOCUMENTED.minimumOwnStake,
      againstMinimum: hype(own!.own - DOCUMENTED.minimumOwnStake),
      lockDays: DOCUMENTED.ownStakeLockDays,
    })),
    about: makeBlock([registerIn], [], () => {
      if (row.ref.withheld) return VALIDATORS_REASON.WITHHELD;
      const group = concentrationOf(register).groups.find(({ key }) => key === row.group);
      return {
        description: row.description?.text ?? null,
        descriptionReason: row.description ? null : VALIDATORS_REASON.NO_DESCRIPTION,
        descriptionCut: row.description?.cut ?? false,
        linksRemoved: row.description?.linksRemoved ?? 0,
        group: group ? { label: group.label, validators: group.validators, share: group.share } : null,
      };
    }),
    delegators: makeBlock([registerIn, known.part], [], (flag) => {
      flagUnread(known, flag);
      const rows = known.rows
        .flatMap(({ address: who, parts, delegated }, index) => parts.filter(([validator]) => validator === address).map(([, amount]) => ({ rank: index + 1, address: who, amount, delegated })))
        .sort((a, b) => b.amount - a.amount);
      const total = sumOf(rows, ({ amount }) => amount);
      return {
        scope: known.scope,
        hype: hype(total),
        shareOfItsStake: shareOf(total, row.stake),
        rows: rows.map(({ rank, address: who, amount, delegated }) => ({ rank, address: who, hype: hype(amount), shareOfItsStake: shareOf(amount, row.stake), shareOfTheirs: shareOf(amount, delegated) })),
      };
    }),
    events: makeBlock([registerIn, known.part], [], (flag) => {
      flagUnread(known, flag);
      if (cutAddresses(known, 'month') > 0) flag(VALIDATORS_REASON.HISTORY_CUT);
      const within = inside(known, 'month');
      const events = known.events.filter((event) => within(event) && (event.from === address || event.to === address)).sort(bySize);
      // The two sides as the source gives them: moves included.
      const raw = known.rows.flatMap((one) => one.events.flatMap(([at, kind, amount, validator]) => (validator === address && within({ at }) ? [{ kind, amount }] : [])));
      const side = (kind: 0 | 1, end: 'from' | 'to') => {
        const all = raw.filter((event) => event.kind === kind);
        return { hype: hype(sumOf(all, ({ amount }) => amount)), movedHype: hype(sumOf(events, (event) => (event.kind === 'moved' && event[end] === address ? event.hype : 0))), events: all.length };
      };
      const delegated = side(0, 'to');
      const undelegated = side(1, 'from');
      const rows = shownEvents(events);
      return {
        scope: known.scope,
        from: windowFrom(known, 'month'),
        to: known.through,
        cutAddresses: cutAddresses(known, 'month'),
        delegated,
        undelegated,
        delegatedLessUndelegated: delegated.events > 0 && undelegated.events > 0 ? hype(delegated.hype - undelegated.hype) : null,
        total: events.length,
        rows,
        validators: namedIn(register, rows),
      };
    }),
    history: makeBlock([registerIn, daysPart(inputs)], [], (flag) => {
      const points = allDays(inputs, flag).flatMap(({ readAt, rows }) => rows.filter(({ validator }) => validator === address).map(({ stake, status, commission }) => ({ at: readAt, hype: hype(stake), status, commission })));
      return points.length > 0 ? { since: points[0].at, points } : VALIDATORS_REASON.NOT_IN_EARLIER_REGISTER;
    }),
  };
  return { page: pageOf(blocks, [{ figure: 'Number and full list of its delegators', reason: VALIDATORS_REASON.NO_DELEGATOR_INDEX }]), ...blocks };
}
