import { DAY_MS, MOVEMENT_FLOOR_USD, READ_FLOOR_USD } from '../../constants/vaults';
import type { Book, Depositors, ValueHistory } from '../../contracts/vaults/shared';
import type { CountAndUsd } from '../../contracts/vaults/status';
import type { PerpAccount } from './vaults.accounts';
import { hasReading, readSetOf, type Directory, type DirectoryRow, type ReadRow } from './vaults.directory';
import { fraction, shareOf, sumOf, usd } from './vaults.numbers';
import { listIsComplete, SERIES, valueOf, windowOf, type VaultReading, type VaultWindow } from './vaults.reading';

/* The panels more than one page shows. Pure. */

export const totalOf = (rows: readonly { value: number }[]): CountAndUsd => ({ vaults: rows.length, usd: usd(sumOf(rows, (row) => row.value)) });
export const withShare = (rows: readonly { value: number }[], whole: number): CountAndUsd & { share: number | null } => {
  const total = totalOf(rows);
  return { ...total, share: shareOf(total.usd, whole) };
};

export const readRowsOf = (directory: Directory): ReadRow[] => readSetOf(directory).filter(hasReading);
export function readSet(directory: Directory) {
  const rows = readRowsOf(directory);
  const held = totalOf(rows);
  return { floorUsd: READ_FLOOR_USD, read: rows.length, expected: readSetOf(directory).length, usd: held.usd, shareOfUserVaults: shareOf(held.usd, directory.openUsd) };
}

const TOP = 5;
interface Movement {
  address: string;
  name: string;
  usd: number;
  return: number | null;
  returnReason: string | null;
}
const movements = (rows: readonly ReadRow[], window: VaultWindow, field: 'flow' | 'gain'): Movement[] =>
  rows.flatMap(({ address, name, reading }) => {
    const figures = reading.windows[window];
    return figures && Math.abs(figures[field]) >= MOVEMENT_FLOOR_USD ? [{ address, name, usd: figures[field], return: figures.ret, returnReason: figures.why }] : [];
  });
const counted = (list: readonly Movement[]): CountAndUsd => ({ vaults: list.length, usd: usd(sumOf(list, (row) => row.usd)) });

export function flowWindow(rows: readonly ReadRow[], window: VaultWindow) {
  const all = movements(rows, window, 'flow').sort((a, b) => b.usd - a.usd);
  const into = all.filter((row) => row.usd > 0);
  const out = all.filter((row) => row.usd < 0).reverse();
  const short = ({ address, name, usd: amount }: Movement) => ({ address, name, usd: amount });
  return { netUsd: counted(all).usd, in: counted(into), out: counted(out), largestIn: into.slice(0, TOP).map(short), largestOut: out.slice(0, TOP).map(short) };
}
export function gainWindow(rows: readonly ReadRow[], window: VaultWindow) {
  const all = movements(rows, window, 'gain').sort((a, b) => b.usd - a.usd);
  const gained = all.filter((row) => row.usd > 0);
  const lost = all.filter((row) => row.usd < 0).reverse();
  return { netUsd: counted(all).usd, gained: counted(gained), lost: counted(lost), largestGains: gained.slice(0, TOP), largestLosses: lost.slice(0, TOP) };
}

/** The 30 days of each vault read. A reading without a point in the window gives no row. */
export function resultRows(rows: readonly ReadRow[]) {
  return rows.flatMap(({ address, name, value, reading }) => {
    const month = reading.windows.month;
    if (!month) return [];
    return [{ address, name, valueUsd: value, gainUsd: month.gain, return: month.ret, returnReason: month.why, deepestFall: reading.monthFall?.share ?? null, netFlowUsd: month.flow }];
  });
}

export function historyOf(reading: VaultReading): ValueHistory {
  return {
    valueUsd: valueOf(reading),
    windows: Object.fromEntries(SERIES.map((name) => [name, windowOf(reading.series[name], name)])) as ValueHistory['windows'],
    series: reading.series,
  };
}

export function depositorsOf(reading: VaultReading, readAt: number): Depositors {
  const value = valueOf(reading);
  const listedUsd = usd(sumOf(reading.depositors, (row) => row[1]));
  const complete = listIsComplete(reading);
  return {
    listed: reading.depositors.length,
    leaderIncluded: reading.depositors.some(([address]) => address === null),
    complete,
    total: reading.followerCount ?? (complete ? reading.depositors.length : null),
    listedUsd,
    listedShare: shareOf(listedUsd, value),
    topTenUsd: usd(sumOf(reading.depositors.slice(0, 10), (row) => row[1])),
    gainSinceEntryUsd: usd(sumOf(reading.depositors, (row) => row[2])),
    stillLocked: reading.depositors.filter((row) => row[5] > readAt).length,
    rows: reading.depositors.map(([address, balance, gain, days, enteredAt, lockedUntil]) => ({
      address: address ?? reading.leader,
      leader: address === null,
      valueUsd: balance,
      share: shareOf(balance, value),
      gainSinceEntryUsd: gain,
      days,
      enteredAt,
      lockedUntil,
    })),
  };
}

export function bookOf(accounts: readonly PerpAccount[], shown: number): Book {
  const holding = accounts.filter((account) => account.positions.length > 0);
  const positions = holding.flatMap((account) => account.positions).sort((a, b) => b.valueUsd - a.valueUsd);
  const accountValue = sumOf(holding, (account) => account.value);
  const longUsd = sumOf(positions, (row) => (row.side === 'long' ? row.valueUsd : 0));
  const shortUsd = sumOf(positions, (row) => (row.side === 'short' ? row.valueUsd : 0));
  const marginUsed = sumOf(holding, (account) => account.marginUsed);
  return {
    accountValueUsd: usd(holding.length > 0 ? accountValue : sumOf(accounts, (account) => account.value)),
    grossUsd: usd(longUsd + shortUsd),
    longUsd: usd(longUsd),
    shortUsd: usd(shortUsd),
    leverage: accountValue > 0 ? fraction((longUsd + shortUsd) / accountValue) : null,
    marginUsedUsd: usd(marginUsed),
    marginShare: shareOf(marginUsed, accountValue),
    anyLiquidationPrice: positions.some((row) => row.liquidationPrice !== null),
    total: positions.length,
    rows: positions.slice(0, shown),
  };
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const value = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return Math.round(value * 10) / 10;
}
export const createdWithin = (rows: readonly DirectoryRow[], days: number, readAt: number): DirectoryRow[] => rows.filter((row) => readAt - row.createdAt < days * DAY_MS);
