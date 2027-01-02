import type { VaultData } from '../../../types/vault.types';
import { leaderText } from '../../../utils/leader-text';

/*
 * The compact copy of Hyperliquid's list of all vaults that the Vaults section reads, written by the list poller from the
 * answer it already has. Pure.
 */

export const VAULTS_DIGEST_KEY = 'vaults:section:list:v1';
export const VAULTS_DIGEST_META_KEY = 'vaults:section:list:meta:v1';

export interface VaultsDigestMeta {
  /** When our poller read the file. */
  readAt: number;
  /** When Hyperliquid wrote the file (its `Last-Modified`), null when not given. */
  fileAt: number | null;
  hash: string;
}

/** `[address, name, leader, value, createdAt, closed (1) or open (0), gain 24h, 7d, 30d, since creation]`; no gain on a closed vault. */
export type VaultDigestRow = [string, string, string, number, number, 0 | 1, number?, number?, number?, number?];
export interface VaultsDigest {
  rows: VaultDigestRow[];
  /** The inner vaults of a parent (HLP's): in no list and in no total. */
  inner: string[];
}

type PnlRows = [string, string[]][];
const cents = (value: number): number => Math.round(value * 100) / 100;
/** The gain of a window: the last point of its series less the first. */
function gainOf(pnls: PnlRows, window: string): number {
  const points = pnls.find(([name]) => name === window)?.[1] ?? [];
  const gain = Number(points[points.length - 1]) - Number(points[0]);
  return Number.isFinite(gain) ? cents(gain) : 0;
}

export function digestVaults(raw: readonly VaultData[]): VaultsDigest {
  const seen = new Set<string>();
  const rows: VaultDigestRow[] = [];
  const inner: string[] = [];
  for (const vault of raw) {
    const { summary } = vault;
    const address = String(summary?.vaultAddress ?? '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(address) || seen.has(address)) continue;
    seen.add(address);
    if (summary.relationship?.type === 'child') {
      inner.push(address);
      continue;
    }
    const value = Number(summary.tvl);
    if (summary.tvl === '' || !Number.isFinite(value) || value < 0) continue;
    const base = [address, leaderText(summary.name), String(summary.leader).toLowerCase(), cents(value), Number(summary.createTimeMillis)] as const;
    if (summary.isClosed) {
      rows.push([...base, 1]);
      continue;
    }
    const pnls = (vault as unknown as { pnls?: PnlRows }).pnls ?? [];
    rows.push([...base, 0, gainOf(pnls, 'day'), gainOf(pnls, 'week'), gainOf(pnls, 'month'), gainOf(pnls, 'allTime')]);
  }
  return { rows, inner };
}
