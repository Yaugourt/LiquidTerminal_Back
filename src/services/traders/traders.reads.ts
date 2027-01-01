import { z } from 'zod';
import { logDeduplicator } from '../../utils/logDeduplicator';
import type { FileDigest } from './traders.file';
import type { LiquidatedCounts } from './traders.liquidated';

/*
 * What the readers of the Traders section hand to the blocks, and the pure parsing of the answers they read. No I/O
 * here: the readers themselves are in `traders.inputs.ts`.
 */

/** The ranking file digest, with when the API downloaded the file. */
export interface FileRead {
  digest: FileDigest;
  readAt: number;
}

/** Addresses with a fill in the last 24 h, as the data indexer counts them. */
export interface ActiveRead {
  count: number;
  /** The change the data indexer gives with it, in percent; its base is not documented. */
  changePct: number | null;
  readAt: number;
}

/** One row of the data indexer's ranking over a window. */
export const rankingRowSchema = z.object({
  user: z.string(),
  fill_count: z.number(),
  total_volume: z.number(),
  realized_pnl: z.number(),
  fees: z.number(),
  total_pnl: z.number(),
  trade_count: z.number(),
  wins: z.number(),
  losses: z.number(),
  win_rate: z.number().nullable(),
  pnl_pct: z.number().nullable(),
  unrealized_pnl: z.number().nullable(),
  account_value: z.number().nullable(),
  rank: z.number(),
  refreshed_at: z.number().nullable(),
});
export type RankingRow = z.infer<typeof rankingRowSchema>;

/** One page of a ranking: its rows (the ones that fit the schema), the total of addresses ranked, when it was computed and read. */
export interface RankingRead {
  rows: RankingRow[];
  total: number | null;
  /** When the data indexer computed the ranking (`refreshed_at` of its rows); null on an empty page. */
  rankedAt: number | null;
  readAt: number;
}

/** The current hourly funding rate of each native market (a fraction, above 0: longs pay shorts), from the market snapshot. */
export interface RatesRead {
  byCoin: ReadonlyMap<string, number>;
  readAt: number | null;
}

export interface SeriesRead {
  points: Array<{ time: number; value: number }>;
  readAt: number;
}

export interface LiquidatedRead {
  counts: LiquidatedCounts;
  hours: number;
  /** When the last liquidation of the window we stored happened; null when the table holds none in it. */
  newestAt: number | null;
  /** Hours of the window with at least one liquidation stored; null when it was not counted. */
  hoursStored: number | null;
  readAt: number;
}

export interface VaultsRead {
  addresses: ReadonlySet<string>;
  readAt: number;
}

const finite = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
};

/** The rows of a page that fit the schema; a row that does not is dropped and logged once. */
export function parseRankingRows(rows: readonly unknown[]): RankingRow[] {
  const out: RankingRow[] = [];
  let dropped = 0;
  for (const row of rows) {
    const parsed = rankingRowSchema.safeParse(row);
    if (parsed.success) out.push({ ...parsed.data, user: parsed.data.user.toLowerCase() });
    else dropped += 1;
  }
  if (dropped > 0) logDeduplicator.warn('Traders: ranking rows that do not fit the contract were dropped', { dropped });
  return out;
}

/** The ranking page as the section reads it. Pure. */
export function rankingRead(page: { rows: readonly unknown[]; total: number | null }, readAt: number): RankingRead {
  const rows = parseRankingRows(page.rows);
  const rankedAt = rows.reduce<number | null>((latest, row) => (row.refreshed_at !== null && (latest === null || row.refreshed_at > latest) ? row.refreshed_at : latest), null);
  return { rows, total: page.total, rankedAt, readAt };
}

/** The 24 h count from the data indexer's tile (`{ value, variationPct }`). Pure. */
export function activeRead(raw: unknown, readAt: number): ActiveRead | null {
  if (!raw || typeof raw !== 'object') return null;
  const count = finite((raw as { value?: unknown }).value);
  if (count === null || count < 0) return null;
  return { count: Math.round(count), changePct: finite((raw as { variationPct?: unknown }).variationPct), readAt };
}

/** The vault addresses of the vault list copy (`summary.vaultAddress`, lower case). Pure. */
export function vaultAddresses(raw: unknown): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    const address = (entry as { summary?: { vaultAddress?: unknown } } | null)?.summary?.vaultAddress;
    if (typeof address === 'string' && address.length > 0) out.add(address.toLowerCase());
  }
  return out;
}

/** The data indexer's most active addresses of a window, as read. */
export interface ActiveListRead {
  hours: number;
  rows: Array<{ user: string; fills: number; volume: number; markets: number; lastFill: number | null }>;
  readAt: number;
}

const activeRowSchema = z.object({
  user: z.string().min(1),
  fill_count: z.coerce.number().finite(),
  total_volume: z.coerce.number().finite(),
  unique_coins: z.coerce.number().finite(),
  last_activity: z.string().nullable().optional(),
});

/** The time of a last fill; the data indexer writes it in UTC without a zone. */
const utcTime = (raw: string | null | undefined): number | null => {
  if (!raw) return null;
  const time = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw}Z`);
  return Number.isFinite(time) ? time : null;
};

/** Parses a most-active answer (`{ data: [...] }` or a bare list); rows that do not fit are dropped. Null when nothing fits. */
export function activeListRead(raw: unknown, hours: number, readAt: number): ActiveListRead | null {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { data?: unknown }).data) ? (raw as { data: unknown[] }).data : null;
  if (!list) return null;
  const rows: ActiveListRead['rows'] = [];
  for (const entry of list) {
    const parsed = activeRowSchema.safeParse(entry);
    if (!parsed.success) continue;
    rows.push({ user: parsed.data.user.toLowerCase(), fills: Math.round(parsed.data.fill_count), volume: parsed.data.total_volume, markets: Math.round(parsed.data.unique_coins), lastFill: utcTime(parsed.data.last_activity) });
  }
  return rows.length > 0 ? { hours, rows, readAt } : null;
}
