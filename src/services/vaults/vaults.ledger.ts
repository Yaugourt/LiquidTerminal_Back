import { DAY_MS, LEDGER_KEEP_MS, LEDGER_PAGE_ROWS, TOP_WITHDRAWERS } from '../../constants/vaults';
import type { LedgerWindow } from '../../contracts/vaults/shared';
import { figure, shareOf, sumOf, usd } from './vaults.numbers';
import type { VaultWindow } from './vaults.reading';

/*
 * The deposits and withdrawals of a vault, from its account's ledger (`userNonFundingLedgerUpdates`). Pure.
 *
 * THE RULE: a row counts only when its own `vault` field is this vault. The ledger of an account also holds what the
 * account does as a depositor elsewhere: HLP's lists its deposits into its own inner vaults and what comes back, which are
 * neither deposits into HLP nor withdrawals from it. Recounted on the 30 days ending 21 Dec 2026 23:37 UTC, the rule gives a
 * net flow within $7 of the one derived from HLP's value and gain, on $14.5M.
 */

export const LEDGER_KINDS = ['deposit', 'withdrawal', 'creation', 'distribution'] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];
/** `[time, index of the kind, dollars, address of who withdrew (null on the others: the ledger does not name a depositor)]`. */
export type LedgerEvent = [number, number, number, string | null];

export interface LedgerCopy {
  /** Kept from this time on. */
  since: number;
  /** Oldest first. */
  events: LedgerEvent[];
  /** Rows of the ledger that are about another vault, left out: time and signed dollars (out of this account is negative). */
  elsewhere: [number, number][];
  /** Time of the newest row read, about this vault or not: where the next read starts. */
  lastRowAt: number | null;
  /** The page limit was reached: rows after `lastRowAt` are not read yet. */
  cut: boolean;
}

const KIND_OF: Record<string, LedgerKind> = { vaultDeposit: 'deposit', vaultWithdraw: 'withdrawal', vaultCreate: 'creation', vaultDistribution: 'distribution' };
const isIn = (kind: number): boolean => LEDGER_KINDS[kind] === 'deposit' || LEDGER_KINDS[kind] === 'creation';

interface LedgerRow {
  time: number;
  delta: { type: string; vault?: string; user?: string; usdc?: string; netWithdrawnUsd?: string };
}

export function readLedgerPage(raw: unknown): LedgerRow[] {
  if (!Array.isArray(raw)) throw new Error('Unexpected userNonFundingLedgerUpdates payload');
  return raw as LedgerRow[];
}

/** Adds one page to the copy. The page starts AT `lastRowAt`, so the rows of that instant are replaced, never counted twice. */
export function addLedgerPage(copy: LedgerCopy, vault: string, page: readonly LedgerRow[]): LedgerCopy {
  const from = copy.lastRowAt ?? Number.NEGATIVE_INFINITY;
  const events = copy.events.filter(([at]) => at < from);
  const elsewhere = copy.elsewhere.filter(([at]) => at < from);
  for (const { time, delta } of page) {
    const kind = KIND_OF[delta.type];
    if (!kind || !delta.vault) continue;
    const amount = usd(figure(kind === 'withdrawal' ? delta.netWithdrawnUsd : delta.usdc, delta.type));
    if (delta.vault.toLowerCase() === vault) events.push([time, LEDGER_KINDS.indexOf(kind), amount, kind === 'withdrawal' ? (delta.user?.toLowerCase() ?? null) : null]);
    else elsewhere.push([time, kind === 'withdrawal' ? amount : -amount]);
  }
  events.sort((a, b) => a[0] - b[0]);
  return { ...copy, events, elsewhere, lastRowAt: page.length > 0 ? page[page.length - 1].time : copy.lastRowAt, cut: page.length >= LEDGER_PAGE_ROWS };
}

/** Reads the ledger on from the copy, page by page. `since` is where a first read starts. */
export async function readLedger(previous: LedgerCopy | null, vault: string, since: number, maxPages: number, read: (startTime: number) => Promise<unknown>): Promise<LedgerCopy> {
  let copy: LedgerCopy = previous ?? { since, events: [], elsewhere: [], lastRowAt: null, cut: false };
  for (let page = 0; page < maxPages; page++) {
    const from = Math.max(copy.lastRowAt ?? 0, since);
    let rows: unknown;
    try {
      rows = await read(from);
    } catch (error) {
      // A page after the first that fails: what was read is kept, `cut` says it goes on, the next read starts there.
      if (page === 0) throw error;
      break;
    }
    copy = addLedgerPage(copy, vault, readLedgerPage(rows));
    // Not the last page, or a whole page of one instant, which cannot be paged through.
    if (!copy.cut || copy.lastRowAt === from) break;
  }
  const keepFrom = Math.max(copy.since, since);
  return { ...copy, since: keepFrom, events: copy.events.filter(([at]) => at >= keepFrom), elsewhere: copy.elsewhere.filter(([at]) => at >= keepFrom) };
}

export const ledgerStart = (now: number): number => now - LEDGER_KEEP_MS;
/** Up to when the copy is whole. */
export const ledgerThrough = (copy: LedgerCopy, readAt: number): number => (copy.cut && copy.lastRowAt !== null ? copy.lastRowAt : readAt);

const HOUR_MS = 3_600_000;

/**
 * The flows of a window `from < time <= to`, the bounds of the value series, so that change of value = net flow + gain. An
 * event at `from` is already in the first value. Buckets are UTC hours (24 h) or UTC days; the first and last are partial.
 */
export function ledgerWindow(copy: LedgerCopy, name: VaultWindow, from: number, to: number): LedgerWindow {
  const inside = copy.events.filter(([at]) => at > from && at <= to);
  const step = name === 'day' ? HOUR_MS : DAY_MS;
  const buckets: LedgerWindow['buckets'] = [];
  for (let at = Math.floor(from / step) * step; at <= to; at += step) buckets.push({ at, depositedUsd: 0, withdrawnUsd: 0, deposits: 0, withdrawals: 0 });
  const start = buckets[0]?.at ?? 0;
  const byAddress = new Map<string, { usd: number; count: number }>();
  for (const [at, kind, amount, user] of inside) {
    const bucket = buckets[Math.floor((at - start) / step)];
    if (isIn(kind)) {
      bucket.depositedUsd += amount;
      bucket.deposits += 1;
      continue;
    }
    bucket.withdrawnUsd += amount;
    bucket.withdrawals += 1;
    if (user === null) continue;
    const seen = byAddress.get(user) ?? { usd: 0, count: 0 };
    byAddress.set(user, { usd: seen.usd + amount, count: seen.count + 1 });
  }
  for (const bucket of buckets) {
    bucket.depositedUsd = usd(bucket.depositedUsd);
    bucket.withdrawnUsd = usd(bucket.withdrawnUsd);
  }
  const deposited = inside.filter(([, kind]) => isIn(kind));
  const withdrawn = inside.filter(([, kind]) => !isIn(kind));
  const depositedUsd = sumOf(deposited, (event) => event[2]);
  const withdrawnUsd = sumOf(withdrawn, (event) => event[2]);
  const top = [...byAddress].sort((a, b) => b[1].usd - a[1].usd || (a[0] < b[0] ? -1 : 1)).slice(0, TOP_WITHDRAWERS).filter(([, seen]) => seen.usd > 0);
  const elsewhere = copy.elsewhere.filter(([at]) => at > from && at <= to);
  return {
    from,
    to,
    step: name === 'day' ? 'hour' : 'day',
    depositedUsd: usd(depositedUsd),
    deposits: deposited.length,
    withdrawnUsd: usd(withdrawnUsd),
    withdrawals: withdrawn.length,
    netUsd: usd(depositedUsd - withdrawnUsd),
    buckets,
    withdrawers: {
      addresses: byAddress.size,
      topShare: shareOf(sumOf(top, ([, seen]) => seen.usd), withdrawnUsd),
      top: top.map(([address, seen]) => ({ address, usd: usd(seen.usd), share: shareOf(seen.usd, withdrawnUsd) ?? 0, withdrawals: seen.count })),
    },
    leftOut: { rows: elsewhere.length, outUsd: usd(-sumOf(elsewhere, ([, amount]) => Math.min(0, amount))), backUsd: usd(sumOf(elsewhere, ([, amount]) => Math.max(0, amount))) },
  };
}
