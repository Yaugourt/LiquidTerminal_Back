import { HYPE_ASSISTANCE_FUND, HYPE_DEAD_ADDRESS, HYPE_NON_CIRCULATING_ADDRESS, HYPE_SYSTEM_ADDRESS, HYPE_ZERO_ADDRESS } from '../../constants/hype';
import { HYPE_REASON } from '../../contracts/hype/status';
import type { HypeSupply, SupplyCohorts, SupplyTopHolders, SupplyWalk } from '../../contracts/hype/supply';
import { makeBlock, pageOf, partOf } from './hype.blocks';
import { hypeAmount, ratio } from './hype.days';
import type { HypeInputs, TokenCopy } from './hype.inputs';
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

const ROLES: Record<string, SupplyTopHolders['rows'][number]['role']> = { [HYPE_SYSTEM_ADDRESS]: 'hyperEvmSystemAddress', [HYPE_ASSISTANCE_FUND]: 'assistanceFund' };

export function buildHypeSupply(inputs: HypeInputs): HypeSupply {
  const { now, spot, token, system, validators, delegations, holders } = inputs;
  const part = {
    spot: partOf('spot', spot, now),
    token: partOf('token', token, now),
    system: partOf('system', system, now),
    validators: partOf('validators', validators, now),
    delegations: partOf('delegations', delegations, now),
    holders: partOf('holders', holders, now),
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
  };
  return { page: pageOf(blocks), ...blocks };
}
