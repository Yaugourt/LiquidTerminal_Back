import type { VaultsDigest } from '../../clients/hyperliquid/vault/vaults.digest';
import { HLP_ADDRESS, LIST_CADENCE, LIST_FILE_STALE_MS, READ_FLOOR_USD, READ_STALE_MS } from '../../constants/vaults';
import { VAULTS_REASON } from '../../contracts/vaults/status';
import { absent, type Copy, type Part } from './vaults.blocks';
import { sumOf, usd } from './vaults.numbers';
import { valueOf, type VaultReading, type VaultSummary, type VaultWindow } from './vaults.reading';

/*
 * Every vault once, with ONE value and ONE gain whatever the page: those of the vault's own reading while it is under three
 * hours old, else those of the list of all vaults. Pure.
 */

export interface ListCopy extends VaultsDigest {
  fileAt: number | null;
}

export interface DirectoryRow {
  address: string;
  name: string;
  leader: string;
  value: number;
  createdAt: number;
  closed: boolean;
  /** Null on a closed vault. */
  gains: Record<VaultWindow | 'allTime', number> | null;
  /** The vault's own reading, at most a day old; its figures are in `value` and `gains` only while fresh. */
  reading: VaultSummary | null;
}

export interface Directory {
  readAt: number;
  fileAt: number | null;
  /** Open user vaults, largest first: neither HLP nor its inner vaults. */
  open: DirectoryRow[];
  openUsd: number;
  closed: DirectoryRow[];
  byAddress: Map<string, DirectoryRow>;
  /** Value of HLP in the list, used while HLP itself is not read. */
  hlpListed: number | null;
  inner: ReadonlySet<string>;
}

export function buildDirectory(list: Copy<ListCopy>, readings: ReadonlyMap<string, VaultSummary>, now: number): Directory {
  const open: DirectoryRow[] = [];
  const closed: DirectoryRow[] = [];
  let hlpListed: number | null = null;
  for (const [address, name, leader, listed, createdAt, isClosed, day = 0, week = 0, month = 0, allTime = 0] of list.data.rows) {
    if (address === HLP_ADDRESS) {
      hlpListed = listed;
      continue;
    }
    const reading = readings.get(address) ?? null;
    const fresh = reading !== null && now - reading.readAt <= READ_STALE_MS ? reading : null;
    const row: DirectoryRow = {
      address,
      name,
      leader,
      createdAt,
      reading,
      // The list file can be behind: a vault just read as closed is closed.
      closed: isClosed === 1 || fresh?.closed === true,
      value: fresh?.value ?? listed,
      gains: { day: fresh?.windows.day?.gain ?? day, week: fresh?.windows.week?.gain ?? week, month: fresh?.windows.month?.gain ?? month, allTime: fresh?.gainAll ?? allTime },
    };
    if (row.closed) closed.push({ ...row, gains: null });
    else open.push(row);
  }
  const largestFirst = (a: DirectoryRow, b: DirectoryRow): number => b.value - a.value || (a.address < b.address ? -1 : 1);
  open.sort(largestFirst);
  closed.sort(largestFirst);
  return {
    readAt: list.readAt,
    fileAt: list.data.fileAt,
    open,
    openUsd: usd(sumOf(open, (row) => row.value)),
    closed,
    byAddress: new Map([...open, ...closed].map((row) => [row.address, row])),
    hlpListed,
    inner: new Set(list.data.inner),
  };
}

/** The vaults of the read set: open, worth the floor or more. */
export const readSetOf = (directory: Directory): DirectoryRow[] => directory.open.filter((row) => row.value >= READ_FLOOR_USD);
export type ReadRow = DirectoryRow & { reading: VaultSummary };
export const hasReading = (row: DirectoryRow): row is ReadRow => row.reading !== null;

export function listPart(directory: Directory | null, now: number): Part {
  if (!directory) return absent(VAULTS_REASON.LIST_NO_DATA);
  const behind = now - directory.readAt > LIST_CADENCE.staleMs;
  const old = directory.fileAt !== null && now - directory.fileAt > LIST_FILE_STALE_MS;
  return { present: true, times: [directory.readAt], stale: behind || old, reasons: [...(behind ? [VAULTS_REASON.COPY_STALE] : []), ...(old ? [VAULTS_REASON.LIST_FILE_OLD] : [])] };
}

/** The readings a panel uses: from the oldest to the newest, stale when one is past the limit. */
export function readingsPart(rows: readonly DirectoryRow[], now: number): Part {
  const times = rows.filter(hasReading).map((row) => row.reading.readAt);
  if (times.length === 0) return absent(VAULTS_REASON.READINGS_NO_DATA);
  const oldest = Math.min(...times);
  const stale = now - oldest > READ_STALE_MS;
  return { present: true, times: [oldest, Math.max(...times)], stale, reasons: stale ? [VAULTS_REASON.COPY_STALE] : [] };
}

/** HLP's one value: its own reading, else the list's. */
export const hlpValue = (hlp: Copy<VaultReading> | null, directory: Directory | null): number | null => (hlp ? valueOf(hlp.data) : (directory?.hlpListed ?? null));
