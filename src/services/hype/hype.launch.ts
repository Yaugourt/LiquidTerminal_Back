import { HYPE_LAUNCH_CLASSES, HYPE_LAUNCH_LEFT_OUT } from '../../constants/hype';
import type { RawTokenHolders } from '../../utils/token-holders.util';
import { hypeAmount } from './hype.days';
import { readLaunchBalances } from './hype.inputs';

/* What the wallets of the launch distribution hold now: every one of them looked up in the two whole holder lists. Pure. */

/** What is left of a launch balance: under 1 %, under 90 %, 90 % to 110 %, more. */
export const LAUNCH_STATES = ['none', 'part', 'same', 'more'] as const;
export type LaunchState = (typeof LAUNCH_STATES)[number];

export interface LaunchClass {
  /** Smallest launch balance of the class. */
  min: number;
  wallets: number;
  launchHype: number;
  /** Spot and staked balance on HyperCore now. */
  hype: number;
  stakedHype: number;
  states: Record<LaunchState, { wallets: number; launchHype: number }>;
}
export interface LaunchCopy {
  /** When the launch distribution was read; the copy's own time is the one of the holder lists. */
  tokenReadAt: number;
  recipients: number;
  leftOut: { address: string; launchHype: number }[];
  classes: LaunchClass[];
  /** The launch wallet that holds the most today. */
  largestNow: { address: string; launchHype: number; hype: number } | null;
}

const stateOf = (left: number): LaunchState => (left < 0.01 ? 'none' : left < 0.9 ? 'part' : left <= 1.1 ? 'same' : 'more');

/** A list as a lookup by lowercase address. A list cut short would read as wallets that sold everything: it is refused. */
function balancesOf(list: RawTokenHolders, name: string): Map<string, number> {
  const rows = Object.entries(list.holders ?? {});
  if (rows.length === 0 || !list.lastUpdate) throw new Error(`${name}: empty`);
  if (list.holdersCount !== undefined && rows.length < list.holdersCount) throw new Error(`${name}: ${rows.length} of ${list.holdersCount} holders`);
  return new Map(rows.map(([address, amount]) => [address.toLowerCase(), Number(amount) || 0]));
}

/** Joins the launch distribution with the two lists. Throws on lists that hold less than what circulates: they are not whole. */
export function joinLaunch(token: unknown, spotList: RawTokenHolders, stakedList: RawTokenHolders, tokenReadAt: number): { readAt: number; data: LaunchCopy } {
  const launch = readLaunchBalances(token);
  const circulating = Number((token as { circulatingSupply?: unknown }).circulatingSupply ?? Number.NaN);
  const [spot, staked] = [balancesOf(spotList, 'HYPE holders'), balancesOf(stakedList, 'staked HYPE holders')];
  let held = 0;
  for (const list of [spot, staked]) for (const amount of list.values()) held += amount;
  if (!(circulating > 0 && held >= circulating)) throw new Error(`The lists hold ${Math.round(held)} HYPE for ${Math.round(circulating)} in circulation`);

  const classes = HYPE_LAUNCH_CLASSES.map((min): LaunchClass => {
    const none = () => ({ wallets: 0, launchHype: 0 });
    return { min, wallets: 0, launchHype: 0, hype: 0, stakedHype: 0, states: { none: none(), part: none(), same: none(), more: none() } };
  });
  let largestNow: LaunchCopy['largestNow'] = null;
  for (const { address, hype: launchHype } of launch) {
    if (launchHype <= 0 || HYPE_LAUNCH_LEFT_OUT.includes(address)) continue;
    const stakedHype = staked.get(address) ?? 0;
    const hype = (spot.get(address) ?? 0) + stakedHype;
    const row = classes[HYPE_LAUNCH_CLASSES.findIndex((min) => launchHype >= min)];
    const state = row.states[stateOf(hype / launchHype)];
    row.wallets++;
    row.launchHype += launchHype;
    row.hype += hype;
    row.stakedHype += stakedHype;
    state.wallets++;
    state.launchHype += launchHype;
    if (hype > (largestNow?.hype ?? 0)) largestNow = { address, launchHype, hype };
  }
  const rounded = (c: LaunchClass): LaunchClass => ({
    ...c,
    launchHype: hypeAmount(c.launchHype),
    hype: hypeAmount(c.hype),
    stakedHype: hypeAmount(c.stakedHype),
    states: Object.fromEntries(LAUNCH_STATES.map((key) => [key, { wallets: c.states[key].wallets, launchHype: hypeAmount(c.states[key].launchHype) }])) as LaunchClass['states'],
  });
  return {
    // The older of the two lists: no figure is newer than it says.
    readAt: Math.min(spotList.lastUpdate!, stakedList.lastUpdate!) * 1000,
    data: {
      tokenReadAt,
      recipients: launch.length,
      leftOut: launch.filter(({ address }) => HYPE_LAUNCH_LEFT_OUT.includes(address)).map(({ address, hype }) => ({ address, launchHype: hype })),
      classes: classes.map(rounded),
      largestNow,
    },
  };
}
