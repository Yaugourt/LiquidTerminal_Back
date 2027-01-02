import { HYPE_ASSISTANCE_FUND, HYPE_DEAD_ADDRESS, HYPE_NON_CIRCULATING_ADDRESS, HYPE_SYSTEM_ADDRESS, HYPE_ZERO_ADDRESS } from '../../constants/hype';
import { HYPE_REASON } from '../../contracts/hype/status';
import type { HypeSupply, SupplyBuysVsRewards, SupplyCohorts, SupplyConcentration, SupplyLaunch, SupplyTopHolders, SupplyWalk } from '../../contracts/hype/supply';
import { makeBlock, pageOf, partOf } from './hype.blocks';
import { addDays, dayOf, eachDay, hypeAmount, ratio, sum } from './hype.days';
import type { HolderCurve, HypeInputs, TokenCopy } from './hype.inputs';
import { LAUNCH_STATES, type LaunchCopy } from './hype.launch';
import { stakingOf, supplyPieces } from './hype.overview';

type WalkRow = SupplyWalk['rows'][number];
type CohortKey = SupplyCohorts['cohorts'][number]['key'];

function walkOf(t: TokenCopy): SupplyWalk {
  const p = supplyPieces(t);
  const row = (key: WalkRow['key'], sign: WalkRow['sign'], hype: number, address: string | null = null): WalkRow => ({ key, sign, hype, shareOfMax: hype / t.max, address });
  const result = t.total - t.emissionsReserve - p.address - p.fund - p.zero - p.dead - p.other;
  return {
    rows: [
      row('max', 'start', t.max),
      row('removedFromMaxSupply', 'minus', p.removed),
      row('total', 'subtotal', t.total),
      row('emissionsReserve', 'minus', t.emissionsReserve),
      row('nonCirculatingAddress', 'minus', p.address, HYPE_NON_CIRCULATING_ADDRESS),
      row('heldByAssistanceFund', 'minus', p.fund, HYPE_ASSISTANCE_FUND),
      row('zeroAddress', 'minus', p.zero, HYPE_ZERO_ADDRESS),
      row('deadAddress', 'minus', p.dead, HYPE_DEAD_ADDRESS),
      ...(p.other > 1e-6 ? [row('otherNonCirculating', 'minus', p.other)] : []),
      row('circulating', 'result', result),
    ],
    residualHype: hypeAmount(result - t.circulating),
  };
}

/** Days of buybacks beside the rewards. */
const REWARD_DAYS = 30;

const curveOf = ({ holders, hype, sums }: HolderCurve): SupplyConcentration['all'] => ({ holders, hype, points: sums.map(([rank, held]) => ({ rank, hype: held, share: held / hype })) });

function launchOf(copy: LaunchCopy): SupplyLaunch {
  const { recipients, leftOut, classes, largestNow, tokenReadAt } = copy;
  const total = (pick: (c: LaunchCopy['classes'][number]) => number): number => hypeAmount(sum(classes.map(pick)));
  return {
    recipients,
    checked: sum(classes.map((c) => c.wallets)),
    leftOut,
    classes: classes.map(({ min, ...rest }) => ({ minHype: min, ...rest })),
    totals: {
      launchHype: total((c) => c.launchHype),
      hype: total((c) => c.hype),
      stakedHype: total((c) => c.stakedHype),
      states: Object.fromEntries(LAUNCH_STATES.map((key) => [key, { wallets: sum(classes.map((c) => c.states[key].wallets)), launchHype: total((c) => c.states[key].launchHype) }])) as SupplyLaunch['totals']['states'],
    },
    largestNow,
    tokenReadAt,
  };
}

/** The last 30 UTC days of buys at most, from the first one stored, beside one day of rewards at today's stake and rate. */
function buysVsRewards({ fundDays, validators, delegations, now }: HypeInputs, flag: (reason: string) => void): SupplyBuysVsRewards | null {
  const { activeStake, rewardYear } = validators!.data;
  const to = addDays(dayOf(now), -1);
  const read = fundDays!.data.days.filter((d) => d.complete && d.day <= to && d.day >= addDays(to, 1 - REWARD_DAYS));
  if (rewardYear === null || read.length === 0) return null;
  const [from, known] = [read[0].day, new Set(read.map((d) => d.day))];
  const missingDays = eachDay(from, to).filter((day) => !known.has(day));
  if (missingDays.length > 0) flag(HYPE_REASON.FUND_DAYS_MISSING);
  const perDay = (stake: number): number => hypeAmount((stake * rewardYear) / 365);
  return {
    from,
    to,
    days: read.map((d) => ({ day: d.day, boughtHype: d.hype })),
    missingDays,
    meanBoughtHype: hypeAmount(sum(read.map((d) => d.hype)) / read.length),
    rewards: {
      perDayHype: perDay(activeStake),
      outsidePerDayHype: delegations ? perDay(Math.max(0, activeStake - delegations.data.nonCirculatingAddress)) : null,
      activeStakeHype: activeStake,
      rewardYearEstimate: rewardYear,
      readAt: validators!.readAt,
    },
  };
}

const ROLES: Record<string, SupplyTopHolders['rows'][number]['role']> = { [HYPE_SYSTEM_ADDRESS]: 'hyperEvmSystemAddress', [HYPE_ASSISTANCE_FUND]: 'assistanceFund' };

export function buildHypeSupply(inputs: HypeInputs): HypeSupply {
  const { now, spot, token, system, validators, delegations, holders, fundDays, launch } = inputs;
  const part = {
    spot: partOf('spot', spot, now),
    token: partOf('token', token, now),
    system: partOf('system', system, now),
    validators: partOf('validators', validators, now),
    delegations: partOf('delegations', delegations, now),
    holders: partOf('holders', holders, now),
    fundDays: partOf('fundDays', fundDays, now),
    launch: partOf('launch', launch, now),
  };

  const blocks = {
    glance: makeBlock([part.token], [part.system], () => {
      const t = token!.data;
      return {
        circulatingHype: t.circulating,
        circulatingShareOfMax: t.circulating / t.max,
        totalHype: t.total,
        totalShareOfMax: t.total / t.max,
        maxHype: t.max,
        emissionsReserveHype: t.emissionsReserve,
        emissionsReserveShareOfMax: t.emissionsReserve / t.max,
        removedFromMaxHype: t.max - t.total,
        removedShareOfMax: (t.max - t.total) / t.max,
        systemAddress: system ? { address: HYPE_SYSTEM_ADDRESS, hype: system.data, shareOfCirculating: ratio(system.data, t.circulating), readAt: system.readAt } : null,
      };
    }),

    walk: makeBlock([part.token], [], () => walkOf(token!.data)),

    values: makeBlock([part.spot, part.token], [part.validators], () => {
      const t = token!.data;
      const price = spot!.data.mark;
      const row = <K extends string>(key: K, hype: number) => ({ key, hype, usd: hype * price });
      return {
        priceUsd: price,
        priceReadAt: spot!.readAt,
        rows: [
          row('max', t.max),
          row('total', t.total),
          row('circulating', t.circulating),
          ...(validators ? [row('staked', validators.data.staked)] : []),
          // The balance the supply figures are made with, so the table agrees with the walk.
          row('heldByAssistanceFund', supplyPieces(t).fund),
          row('emissionsReserve', t.emissionsReserve),
        ],
      };
    }),

    staking: makeBlock([part.validators], [part.token, part.delegations], () => {
      const delegated = (address: string, hype: number | undefined) => (delegations && hype !== undefined ? { address, hype, readAt: delegations.readAt } : null);
      return {
        ...stakingOf(validators!.data, token?.data.total ?? null),
        nonCirculatingAddressDelegated: delegated(HYPE_NON_CIRCULATING_ADDRESS, delegations?.data.nonCirculatingAddress),
        assistanceFundDelegated: delegated(HYPE_ASSISTANCE_FUND, delegations?.data.assistanceFund),
      };
    }),

    genesis: makeBlock([part.token], [], () => {
      const { max, genesis } = token!.data;
      const largest = genesis.largest.reduce((n, r) => n + r.hype, 0);
      const others = genesis.hype - largest;
      return {
        recipients: genesis.recipients,
        totalHype: genesis.hype,
        shareOfMax: genesis.hype / max,
        largest: genesis.largest.map((r) => ({ ...r, shareOfMax: r.hype / max })),
        largestTotal: { hype: largest, shareOfMax: largest / max },
        others: { recipients: genesis.recipients - genesis.largest.length, hype: others, shareOfMax: others / max },
      };
    }),

    cohorts: makeBlock([part.holders], [part.token], () => {
      const h = holders!.data;
      const systemBalances = h.top.filter((row) => ROLES[row.address]).map((row) => row.hype);
      return {
        holders: h.holders,
        heldHype: h.hype,
        cohorts: h.cohorts.map((c, i) => ({
          key: c.label.toLowerCase() as CohortKey,
          minHype: c.min,
          holders: c.count,
          hype: c.hype,
          shareOfHeld: c.hype / h.hype,
          systemAddresses: systemBalances.filter((b) => b >= c.min && (i === 0 || b < h.cohorts[i - 1].min)).length,
        })),
        reconciliation: token
          ? {
              totalHype: token.data.total,
              emissionsReserveHype: token.data.emissionsReserve,
              heldByAddressesHype: h.hype,
              gapHype: hypeAmount(token.data.total - token.data.emissionsReserve - h.hype),
              gapReason: HYPE_REASON.CAUSE_NOT_ESTABLISHED,
              supplyReadAt: token.readAt,
              holdersReadAt: holders!.readAt,
            }
          : null,
      };
    }),

    topHolders: makeBlock([part.holders], [part.token], () => ({
      rows: holders!.data.top.map((row, i) => ({
        rank: i + 1,
        address: row.address,
        role: ROLES[row.address] ?? null,
        hype: row.hype,
        stakedHype: row.staked,
        shareOfMax: token ? row.hype / token.data.max : null,
      })),
    })),

    concentration: makeBlock(
      [part.holders],
      [],
      () => {
        // A copy kept before the curve was has none: the next renewal of the holders brings it.
        const { curve } = holders!.data;
        return curve ? { all: curveOf(curve.all), others: curveOf(curve.others), leftOut: curve.leftOut } : null;
      },
      HYPE_REASON.HOLDERS_NO_DATA
    ),

    launch: makeBlock([part.launch], [], () => launchOf(launch!.data)),

    buysVsRewards: makeBlock([part.fundDays, part.validators], [part.delegations], ({ flag }) => buysVsRewards(inputs, flag)),
  };
  return { page: pageOf(blocks), ...blocks };
}
