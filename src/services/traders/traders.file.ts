import { TRADERS_CONCENTRATION_TOPS, TRADERS_FILE_WINDOWS, TRADERS_SIZE_CLASSES, type TradersFileWindow, type TradersSizeClass } from '../../constants/traders';
import type { LeaderboardResponse } from '../../types/leaderboard.types';
import { nameOrNull } from './traders.names';

/*
 * The digest of one version of Hyperliquid's ranking file (`leaderboardRows`, about 48,000 accounts): every figure the
 * section shows of the listed accounts, made in one pass. Pure. The file is a floor, not the population: every figure
 * here is "of the accounts listed by Hyperliquid".
 *
 * Rules (the section's method):
 * - a window's winners, losers and concentration count only the accounts with a volume in the window (`vlm > 0`); the
 *   accounts with a result and no volume are counted apart (their result is the price of what they hold, not trading);
 * - a share of the N largest is null when N is not smaller than the population (it would be a trivial 100 %);
 * - the volume of an account counts its own side of each trade: a sum of accounts' volumes is never the market volume.
 */

/** One listed account, its numbers parsed. */
export interface FileAccount {
  address: string;
  value: number;
  windows: Record<TradersFileWindow, { pnl: number; vlm: number; roi: number | null }>;
  /** The holder's chosen name when it has the form of a name. */
  name: string | null;
}

export interface FileWindowDigest {
  window: TradersFileWindow;
  traded: number;
  inGain: number;
  inLoss: number;
  atZero: number;
  gains: number;
  losses: number;
  net: number;
  volume: number;
  noVolume: { accounts: number; net: number };
  /** The share of the N largest, per measure, among the accounts that traded. */
  concentration: Array<{ top: number; volumeShare: number | null; gainsShare: number | null; lossesShare: number | null }>;
}

export interface FileClassDigest {
  key: TradersSizeClass;
  min: number;
  max: number | null;
  accounts: number;
  value: number;
  atZero: number;
  /** Its accounts that never traded (`hasTraded`), and their value. */
  neverTraded: { accounts: number; value: number };
  /** Per window: the class's accounts that traded, in gain, in loss, their net and their volume. */
  windows: Record<TradersFileWindow, { traded: number; inGain: number; inLoss: number; net: number; volume: number }>;
}

export interface FileDigest {
  listed: number;
  valueListed: number;
  median: number;
  mean: number;
  atZero: number;
  /** The accounts that never traded (`hasTraded`), and their value. */
  neverTraded: { accounts: number; value: number };
  windows: FileWindowDigest[];
  classes: FileClassDigest[];
  /** The share of the listed value held by the N largest accounts. */
  valueTops: Array<{ top: number; share: number | null }>;
  /** Address (lower case) to the holder's name, for the names that pass the filter only. */
  names: Map<string, string>;
  /** Names in the file, and those the filter refused. */
  nameCounts: { named: number; refused: number };
  /** Every listed account, the largest value first: the Leaderboard sorts and searches them (about 48,000 small rows). */
  accounts: readonly FileAccount[];
}

/**
 * True when the file gives the account a volume in at least one window, its all-time one included. The others never
 * traded under their own address: holders of a large balance, depositors of vaults, and vaults whose inner vaults trade
 * for them (HLP). The file does not say which, so no figure does either.
 */
export const hasTraded = (account: Pick<FileAccount, 'windows'>): boolean => TRADERS_FILE_WINDOWS.some((window) => account.windows[window].vlm > 0);

const num = (raw: unknown): number => {
  const value = typeof raw === 'number' ? raw : parseFloat(String(raw ?? ''));
  return Number.isFinite(value) ? value : 0;
};

const numOrNull = (raw: unknown): number | null => {
  const value = typeof raw === 'number' ? raw : parseFloat(String(raw ?? ''));
  return Number.isFinite(value) ? value : null;
};

/** The share of the `top` largest values in their sum; null when `top` is not smaller than the population or the sum is 0. */
function shareOfTop(sortedDesc: readonly number[], sum: number, top: number): number | null {
  if (top >= sortedDesc.length || sum <= 0) return null;
  let part = 0;
  for (let i = 0; i < top; i += 1) part += sortedDesc[i];
  return part / sum;
}

function median(sortedAsc: readonly number[]): number {
  if (sortedAsc.length === 0) return 0;
  const mid = Math.floor(sortedAsc.length / 2);
  return sortedAsc.length % 2 === 1 ? sortedAsc[mid] : (sortedAsc[mid - 1] + sortedAsc[mid]) / 2;
}

/** Parses the rows of the file; a row without an address is dropped. */
export function parseFileAccounts(file: LeaderboardResponse): { accounts: FileAccount[]; named: number; refused: number } {
  const accounts: FileAccount[] = [];
  let named = 0;
  let refused = 0;
  for (const row of file.leaderboardRows ?? []) {
    if (!row || typeof row.ethAddress !== 'string' || row.ethAddress.length === 0) continue;
    const perf = new Map((row.windowPerformances ?? []).map(([key, value]) => [key, value]));
    const windows = {} as FileAccount['windows'];
    for (const window of TRADERS_FILE_WINDOWS) {
      const entry = perf.get(window);
      windows[window] = { pnl: num(entry?.pnl), vlm: num(entry?.vlm), roi: numOrNull(entry?.roi) };
    }
    const rawName = typeof row.displayName === 'string' && row.displayName.trim().length > 0 ? row.displayName : null;
    const name = nameOrNull(rawName);
    if (rawName !== null) {
      named += 1;
      if (name === null) refused += 1;
    }
    accounts.push({ address: row.ethAddress.toLowerCase(), value: Math.max(0, num(row.accountValue)), windows, name });
  }
  return { accounts, named, refused };
}

function windowDigest(accounts: readonly FileAccount[], window: TradersFileWindow): FileWindowDigest {
  const volumes: number[] = [];
  const gainsList: number[] = [];
  const lossesList: number[] = [];
  let inGain = 0;
  let inLoss = 0;
  let atZero = 0;
  let gains = 0;
  let losses = 0;
  let volume = 0;
  let noVolumeAccounts = 0;
  let noVolumeNet = 0;
  for (const account of accounts) {
    const { pnl, vlm } = account.windows[window];
    if (vlm > 0) {
      volumes.push(vlm);
      volume += vlm;
      if (pnl > 0) {
        inGain += 1;
        gains += pnl;
        gainsList.push(pnl);
      } else if (pnl < 0) {
        inLoss += 1;
        losses += pnl;
        lossesList.push(-pnl);
      } else atZero += 1;
    } else if (pnl !== 0) {
      noVolumeAccounts += 1;
      noVolumeNet += pnl;
    }
  }
  const desc = (list: number[]) => list.sort((a, b) => b - a);
  desc(volumes);
  desc(gainsList);
  desc(lossesList);
  return {
    window,
    traded: volumes.length,
    inGain,
    inLoss,
    atZero,
    gains,
    losses,
    net: gains + losses,
    volume,
    noVolume: { accounts: noVolumeAccounts, net: noVolumeNet },
    concentration: TRADERS_CONCENTRATION_TOPS.map((top) => ({
      top,
      volumeShare: shareOfTop(volumes, volume, top),
      gainsShare: shareOfTop(gainsList, gains, top),
      lossesShare: shareOfTop(lossesList, -losses, top),
    })),
  };
}

function classOf(value: number): number {
  for (let i = TRADERS_SIZE_CLASSES.length - 1; i >= 0; i -= 1) if (value >= TRADERS_SIZE_CLASSES[i].min) return i;
  return 0;
}

function classDigests(accounts: readonly FileAccount[]): FileClassDigest[] {
  const classes: FileClassDigest[] = TRADERS_SIZE_CLASSES.map((entry) => ({
    key: entry.key,
    min: entry.min,
    max: entry.max,
    accounts: 0,
    value: 0,
    atZero: 0,
    neverTraded: { accounts: 0, value: 0 },
    windows: Object.fromEntries(TRADERS_FILE_WINDOWS.map((window) => [window, { traded: 0, inGain: 0, inLoss: 0, net: 0, volume: 0 }])) as FileClassDigest['windows'],
  }));
  for (const account of accounts) {
    const target = classes[classOf(account.value)];
    target.accounts += 1;
    target.value += account.value;
    if (account.value === 0) target.atZero += 1;
    if (!hasTraded(account)) {
      target.neverTraded.accounts += 1;
      target.neverTraded.value += account.value;
    }
    for (const window of TRADERS_FILE_WINDOWS) {
      const { pnl, vlm } = account.windows[window];
      if (vlm <= 0) continue;
      const slot = target.windows[window];
      slot.traded += 1;
      slot.volume += vlm;
      slot.net += pnl;
      if (pnl > 0) slot.inGain += 1;
      else if (pnl < 0) slot.inLoss += 1;
    }
  }
  return classes;
}

/** The digest of one version of the file. */
export function buildFileDigest(file: LeaderboardResponse): FileDigest {
  const { accounts, named, refused } = parseFileAccounts(file);
  accounts.sort((a, b) => b.value - a.value || (a.address < b.address ? -1 : 1));
  const values = accounts.map((account) => account.value);
  const valueListed = values.reduce((sum, value) => sum + value, 0);
  const ascending = [...values].reverse();
  const names = new Map<string, string>();
  for (const account of accounts) if (account.name !== null) names.set(account.address, account.name);
  const classes = classDigests(accounts);
  return {
    listed: accounts.length,
    valueListed,
    median: median(ascending),
    mean: accounts.length > 0 ? valueListed / accounts.length : 0,
    atZero: accounts.reduce((count, account) => count + (account.value === 0 ? 1 : 0), 0),
    neverTraded: classes.reduce((sum, entry) => ({ accounts: sum.accounts + entry.neverTraded.accounts, value: sum.value + entry.neverTraded.value }), { accounts: 0, value: 0 }),
    windows: TRADERS_FILE_WINDOWS.map((window) => windowDigest(accounts, window)),
    classes,
    valueTops: TRADERS_CONCENTRATION_TOPS.map((top) => ({ top, share: shareOfTop(values, valueListed, top) })),
    names,
    nameCounts: { named, refused },
    accounts,
  };
}
