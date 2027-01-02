import {
  PM_ACCOUNTS_PAGE_SIZE,
  PM_ACCOUNTS_STALE_AFTER_MS,
  PM_CAPS,
  PM_DOCS_PAGE,
  PM_DOCS_READ_AT,
  PM_PERP_OF_TOKEN,
  PM_RATIOS_STALE_AFTER_MS,
  PM_RESERVES_STALE_AFTER_MS,
  PM_RETIRED_TOKENS,
  PM_STRESS_TOKEN,
  PM_TOP_SHARE_OF,
} from '../../constants/portfolio-margin';
import type { PmAccountRow, PmAccountStats, PmAccounts, PmAccountsPage, PmAsOf, PmGlance, PmOverview, PmReserveRow, PmReserves, PmTokenAmount } from '../../contracts/portfolio-margin/overview';
import { PM_REASON } from '../../contracts/portfolio-margin/status';
import { blockNeedingAll, missingPart, required, unavailableBecause, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';
import { stressOf } from './pm.stress';
import type { PmAccount, PmReserve } from './portfolio-margin.service';

/*
 * The blocks of `GET /portfolio-margin/overview` and `GET /portfolio-margin/accounts`, built from the reserves read, the
 * scan's copy of the accounts and the copy of the margin ratios. Pure: no I/O, no clock but the one given. A figure no
 * input can give is null, a block no input can give is `unavailable`. The retired tokens are dropped first, so no figure
 * below can count them.
 */

/** The reserves as read, and when. */
export interface PmReservesRead {
  reserves: PmReserve[];
  readAt: number;
}

/** The scan's copy of the accounts: the accounts it holds and how many addresses it has checked. */
export interface PmAccountsCopy {
  accounts: PmAccount[];
  checked: number;
}

/** The copy of the margin ratios: off (the switch), or the ratios held by address. */
export interface PmRatiosCopy {
  enabled: boolean;
  ratios: Record<string, { ratio: number; at: number }>;
}

export interface PmInput {
  reserves: PmReservesRead | null;
  accounts: PmAccountsCopy | null;
  /** The scan is switched off: a missing copy will not fill by itself. Absent: it is on. */
  scanOff?: boolean;
  ratios: PmRatiosCopy;
  now: number;
}

const retired = (token: number) => PM_RETIRED_TOKENS.has(token);
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
/** A sum of dollars, or null when one of its parts has no price (a partial sum is not a figure). */
const sumUsd = (values: ReadonlyArray<number | null>): number | null => (values.some((value) => value === null) ? null : sum(values as number[]));
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

/** One reserve of the read as a row: the role, the caps of the documentation and the part of them in use. */
function reserveRow(reserve: PmReserve): PmReserveRow {
  const collateral = reserve.ltv > 0;
  const px = reserve.oraclePx > 0 ? reserve.oraclePx : null;
  const caps = PM_CAPS.find((entry) => entry.token === reserve.token) ?? null;
  const share = (amount: number, cap: number | undefined) => (cap === undefined || cap <= 0 ? null : amount / cap);
  return {
    token: reserve.token,
    name: reserve.name,
    role: collateral ? 'collateral' : 'lent',
    ltv: reserve.ltv,
    liquidationThreshold: collateral ? 0.5 + 0.5 * reserve.ltv : null,
    oraclePx: px,
    supplied: reserve.totalSupplied,
    suppliedUsd: px === null ? null : reserve.totalSupplied * px,
    borrowed: reserve.totalBorrowed,
    borrowedUsd: px === null ? null : reserve.totalBorrowed * px,
    utilization: collateral ? null : reserve.utilization,
    borrowRate: collateral ? null : reserve.borrowApy,
    supplyRate: collateral ? null : reserve.supplyApy,
    freeLiquidity: collateral ? null : reserve.balance ?? reserve.totalSupplied - reserve.totalBorrowed,
    caps: caps ? { docName: caps.docName, supply: caps.supply, borrow: caps.borrow } : null,
    capUsed: { supply: share(reserve.totalSupplied, caps?.supply.global), borrow: share(reserve.totalBorrowed, caps?.borrow?.global) },
  };
}

/** The reserves of the read without the retired tokens, the lent ones first, then each group by supplied dollars. */
export function reserveRows(reserves: readonly PmReserve[]): PmReserveRow[] {
  return reserves
    .filter((reserve) => !retired(reserve.token))
    .map(reserveRow)
    .sort((a, b) => (a.role === b.role ? (b.suppliedUsd ?? -1) - (a.suppliedUsd ?? -1) || a.token - b.token : a.role === 'lent' ? -1 : 1));
}

function glanceData(rows: readonly PmReserveRow[], accounts: { found: number; withDebt: number; debtUsd: number } | null): PmGlance {
  const lent = rows.filter((row) => row.role === 'lent');
  const collateral = rows.filter((row) => row.role === 'collateral');
  const borrowedRows = rows.filter((row) => row.borrowed > 0);
  const parts = (list: readonly PmReserveRow[], usd: (row: PmReserveRow) => number | null) =>
    list.flatMap((row) => {
      const value = usd(row);
      return value === null || value <= 0 ? [] : [{ token: row.token, name: row.name, usd: value }];
    });
  const borrowedUsd = sumUsd(borrowedRows.map((row) => row.borrowedUsd));
  const lentUsd = sumUsd(lent.map((row) => row.suppliedUsd));
  const lentBorrowed = sumUsd(lent.map((row) => row.borrowedUsd));
  return {
    borrowed: { usd: borrowedUsd, parts: parts(borrowedRows, (row) => row.borrowedUsd) },
    lent: { usd: lentUsd, parts: parts(lent, (row) => row.suppliedUsd), borrowedShare: lentUsd !== null && lentUsd > 0 && lentBorrowed !== null ? lentBorrowed / lentUsd : null },
    collateral: { usd: sumUsd(collateral.map((row) => row.suppliedUsd)), parts: parts(collateral, (row) => row.suppliedUsd) },
    accounts: accounts ? { found: accounts.found, withDebt: accounts.withDebt, coverage: borrowedUsd !== null && borrowedUsd > 0 ? accounts.debtUsd / borrowedUsd : null } : null,
  };
}

/** The perpetual market of a token held as collateral. */
const perpOf = (name: string) => PM_PERP_OF_TOKEN[name] ?? name;

/** One account of the scan's copy as a row, the retired tokens dropped, its supplies split by the role of their reserve. */
function accountRow(account: PmAccount, roles: ReadonlyMap<number, PmReserveRow['role']>, ratios: PmRatiosCopy): PmAccountRow {
  const keep = (list: readonly { token: number; name: string; amount: number; usd: number }[]): PmTokenAmount[] =>
    list.filter((entry) => !retired(entry.token)).map((entry) => ({ token: entry.token, name: entry.name, amount: entry.amount, usd: entry.usd }));
  const borrows = keep(account.borrows).sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0) || byName(a, b));
  const supplies = keep(account.supplies);
  // A supply of a reserve the read does not list is left out: its role is unknown.
  const collateral = supplies.filter((entry) => roles.get(entry.token) === 'collateral').sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0) || byName(a, b));
  const lent = supplies.filter((entry) => roles.get(entry.token) === 'lent').sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0) || byName(a, b));
  const coins = new Set(collateral.map((entry) => perpOf(entry.name)));
  const ratio = ratios.enabled ? ratios.ratios[account.address] : undefined;
  return {
    address: account.address,
    debtUsd: sum(borrows.map((entry) => entry.usd ?? 0)),
    borrows,
    collateral,
    collateralUsd: sum(collateral.map((entry) => entry.usd ?? 0)),
    lent,
    lentUsd: sum(lent.map((entry) => entry.usd ?? 0)),
    shorts: account.perps.filter((perp) => perp.size < 0 && coins.has(perp.coin)).map((perp) => ({ coin: perp.coin, size: perp.size, notionalUsd: perp.notionalUsd })),
    marginRatio: ratio ? ratio.ratio : null,
    ratioAt: ratio ? ratio.at : null,
    readAt: account.updatedAt,
  };
}

/** The accounts of the copy as rows, sorted for each view. Accounts never read (no balance yet) are left out. */
export function accountRows(copy: PmAccountsCopy, reserves: readonly PmReserveRow[], ratios: PmRatiosCopy): { borrowers: PmAccountRow[]; suppliers: PmAccountRow[]; all: PmAccountRow[] } {
  const roles = new Map(reserves.map((row) => [row.token, row.role]));
  const all = copy.accounts.filter((account) => account.updatedAt > 0).map((account) => accountRow(account, roles, ratios));
  const borrowers = all.filter((row) => row.debtUsd > 0).sort((a, b) => b.debtUsd - a.debtUsd || a.address.localeCompare(b.address));
  const suppliers = all.filter((row) => row.lentUsd > 0).sort((a, b) => b.lentUsd - a.lentUsd || a.address.localeCompare(b.address));
  return { borrowers, suppliers, all };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function accountStats(rows: ReturnType<typeof accountRows>, checked: number, borrowedUsd: number | null): PmAccountStats {
  const debtUsd = sum(rows.borrowers.map((row) => row.debtUsd));
  const top = sum(rows.borrowers.slice(0, PM_TOP_SHARE_OF).map((row) => row.debtUsd));
  return {
    found: rows.all.length,
    withDebt: rows.borrowers.length,
    suppliers: rows.suppliers.length,
    debtUsd,
    lentUsd: sum(rows.suppliers.map((row) => row.lentUsd)),
    coverage: borrowedUsd !== null && borrowedUsd > 0 ? debtUsd / borrowedUsd : null,
    topShare: { of: PM_TOP_SHARE_OF, share: debtUsd > 0 ? top / debtUsd : null },
    medianDebtUsd: median(rows.borrowers.map((row) => row.debtUsd)),
    checked,
    ratiosRead: rows.borrowers.filter((row) => row.marginRatio !== null).length,
  };
}

/** The reserves read as an input: `unavailable` without a read, `stale` past three minutes. */
export function reservesPart(read: PmReservesRead | null, now: number): Part {
  if (!read) return missingPart(PM_REASON.RESERVES_NO_READ);
  const status = ageStatus(read.readAt, now, PM_RESERVES_STALE_AFTER_MS);
  return { status, readAt: read.readAt, source: ['hyperliquid'], reasons: status === 'stale' ? [PM_REASON.RESERVES_STALE] : [] };
}

/** When the oldest account of the copy was read; null when none was. */
export const accountsReadAt = (copy: PmAccountsCopy | null): number | null => {
  const times = (copy?.accounts ?? []).flatMap((account) => (account.updatedAt > 0 ? [account.updatedAt] : []));
  return times.length === 0 ? null : Math.min(...times);
};

/**
 * The scan's copy as an input: `unavailable` while it holds no account read (with the reason of a scan that is switched off
 * when it is), `stale` when its oldest is past 90 minutes.
 */
export function accountsPart({ accounts: copy, scanOff, now }: Pick<PmInput, 'accounts' | 'scanOff' | 'now'>): Part {
  const readAt = accountsReadAt(copy);
  if (readAt === null) return missingPart(scanOff ? PM_REASON.ACCOUNTS_OFF : PM_REASON.ACCOUNTS_NO_COPY);
  const status = ageStatus(readAt, now, PM_ACCOUNTS_STALE_AFTER_MS);
  return { status, readAt, source: ['hyperliquid'], reasons: status === 'stale' ? [PM_REASON.ACCOUNTS_STALE] : [] };
}

/** When the oldest ratio held was read; null when none is, or the switch is off. */
export const ratiosReadAt = (ratios: PmRatiosCopy): number | null => {
  if (!ratios.enabled) return null;
  const times = Object.values(ratios.ratios).map((entry) => entry.at);
  return times.length === 0 ? null : Math.min(...times);
};

/**
 * The ratios as an optional input of the accounts: none while the switch is off (the rows say null and the stats say 0
 * read, the block is not made partial by a decision), missing once it is on and nothing is held, stale past 45 minutes.
 */
export function ratiosParts(ratios: PmRatiosCopy, now: number): Part[] {
  if (!ratios.enabled) return [];
  const readAt = ratiosReadAt(ratios);
  if (readAt === null) return [missingPart(PM_REASON.RATIO_NO_COPY)];
  const status = ageStatus(readAt, now, PM_RATIOS_STALE_AFTER_MS);
  return [{ status, readAt, source: ['hyperliquid'], reasons: status === 'stale' ? [PM_REASON.RATIO_STALE] : [] }];
}

export function asOfOf(input: PmInput): PmAsOf {
  return { reservesAt: input.reserves?.readAt ?? null, accountsAt: accountsReadAt(input.accounts), ratiosAt: ratiosReadAt(input.ratios), capsReadAt: PM_DOCS_READ_AT };
}

/**
 * The Portfolio margin overview for a reserves read, an accounts copy and a ratios copy, any of which may be missing.
 *
 * - `reserves` and `glance` need the reserves; the glance takes the accounts as an optional input (the coverage);
 * - `accounts` needs the accounts and the reserves (the role of each supply comes from its reserve); the ratios are optional;
 * - `stress` needs both too, and a HYPE reserve that is collateral with a price;
 * - `liquidations` is not stored by the back yet.
 */
export function buildPmOverview(input: PmInput): PmOverview {
  const { now } = input;
  const reserves = reservesPart(input.reserves, now);
  const accounts = accountsPart(input);
  const rows = input.reserves ? reserveRows(input.reserves.reserves) : null;
  const listed = rows && input.accounts ? accountRows(input.accounts, rows, input.ratios) : null;
  const borrowedUsd = rows ? glanceData(rows, null).borrowed.usd : null;
  const stats = listed && input.accounts ? accountStats(listed, input.accounts.checked, borrowedUsd) : null;
  const stress = listed && rows && input.accounts && stats ? stressOf(listed.borrowers, input.accounts.accounts, rows, stats) : null;
  const noStressReserve = rows !== null && !rows.some((row) => row.name === PM_STRESS_TOKEN && row.role === 'collateral' && row.oraclePx !== null);

  return {
    asOf: asOfOf(input),
    glance: blockNeedingAll([reserves], () => glanceData(required(rows), stats && stats.found > 0 ? stats : null), [accounts]),
    reserves: blockNeedingAll([reserves], (): PmReserves => ({ rows: required(rows), capsSource: { page: PM_DOCS_PAGE, readAt: PM_DOCS_READ_AT } }), []),
    accounts: blockNeedingAll(
      [accounts, reserves],
      (): PmAccounts => {
        const list = required(listed);
        return { stats: required(stats), borrowers: list.borrowers.slice(0, PM_ACCOUNTS_PAGE_SIZE), suppliers: list.suppliers.slice(0, PM_ACCOUNTS_PAGE_SIZE), pageSize: PM_ACCOUNTS_PAGE_SIZE };
      },
      ratiosParts(input.ratios, now)
    ),
    stress: noStressReserve ? unavailableBecause(PM_REASON.STRESS_NO_RESERVE) : blockNeedingAll([accounts, reserves], () => required(stress)),
    liquidations: unavailableBecause(PM_REASON.LIQUIDATIONS_NOT_STORED),
  };
}

/** True when a block of the overview has data: otherwise the route answers 503 and the client asks again. */
export function hasPmData(overview: PmOverview): boolean {
  return [overview.glance, overview.reserves, overview.accounts].some((entry) => entry.status !== 'unavailable');
}

/** One page of a view of the accounts (pages count from 1; a page past the end is empty, with the total). */
export function buildPmAccountsPage(input: PmInput, view: 'borrowers' | 'suppliers', page: number): PmAccountsPage {
  const reserves = reservesPart(input.reserves, input.now);
  const accounts = accountsPart(input);
  return {
    asOf: asOfOf(input),
    list: blockNeedingAll(
      [accounts, reserves],
      () => {
        const rows = accountRows(required(input.accounts), reserveRows(required(input.reserves).reserves), input.ratios)[view];
        const start = (page - 1) * PM_ACCOUNTS_PAGE_SIZE;
        return { view, page, pageSize: PM_ACCOUNTS_PAGE_SIZE, total: rows.length, rows: rows.slice(start, start + PM_ACCOUNTS_PAGE_SIZE) };
      },
      ratiosParts(input.ratios, input.now)
    ),
  };
}
