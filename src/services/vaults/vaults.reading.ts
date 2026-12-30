import { COMPLETE_LIST_TOLERANCE, MOVEMENT_FLOOR_USD } from '../../constants/vaults';
import { VAULTS_REASON } from '../../contracts/vaults/status';
import type { DrawdownFigures, WindowFigures } from '../../contracts/vaults/shared';
import { leaderText } from '../../utils/leader-text';
import { figure, fraction, sumOf, usd } from './vaults.numbers';

/* One `vaultDetails` answer: its compact copy, and what its series say of a window. Pure. */

export const WINDOWS = ['day', 'week', 'month'] as const;
export type VaultWindow = (typeof WINDOWS)[number];
export const SERIES = ['day', 'week', 'month', 'allTime'] as const;
export type SeriesName = (typeof SERIES)[number];
/** `[time, value, gain since the start of the window]`. */
export type SeriesPoint = [number, number, number];
/** `[address (null: the leader's own row), balance, gain since entry, days, entered at, locked until]`. */
export type DepositorRow = [string | null, number, number, number, number, number];

export interface VaultReading {
  address: string;
  name: string;
  leader: string;
  description: string;
  leaderShare: number;
  profitShare: number;
  depositsOpen: boolean;
  closesOnWithdraw: boolean;
  closed: boolean;
  inner: string[];
  parent: string | null;
  series: Record<SeriesName, SeriesPoint[]>;
  /** Gain of the vault's OWN perps account over the month window: for a parent vault, its result without its inner vaults. Absent from a copy kept before it was read. */
  perpGain30d?: number | null;
  /** Balances above zero only: the source also lists people who left. */
  depositors: DepositorRow[];
  leftDepositors: number;
  /** The source's own count, when it gives one (absent on 2026-12-22). */
  followerCount: number | null;
}

type Raw = Record<string, unknown>;
type Portfolio = [string, { accountValueHistory: [number, string][]; pnlHistory: [number, string][] }][];
const address = (value: unknown): string => {
  const text = String(value ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(text)) throw new Error('vaultDetails: not an address');
  return text;
};

function seriesOf(portfolio: Portfolio, name: SeriesName | 'perpMonth'): SeriesPoint[] {
  const window = portfolio.find(([key]) => key === name)?.[1];
  if (!window) return [];
  const gains = new Map(window.pnlHistory.map(([at, gain]) => [at, figure(gain, 'pnlHistory')]));
  return window.accountValueHistory
    .filter(([at]) => gains.has(at))
    .map(([at, value]): SeriesPoint => [at, usd(figure(value, 'accountValueHistory')), usd(gains.get(at)!)])
    .sort((a, b) => a[0] - b[0]);
}

/** Null when Hyperliquid knows no vault at this address. Throws on an answer that cannot be read. */
export function readVaultDetails(raw: unknown): VaultReading | null {
  if (raw === null) return null;
  const details = raw as Raw;
  if (!Array.isArray(details.portfolio) || !Array.isArray(details.followers)) throw new Error('Unexpected vaultDetails payload');
  const relation = details.relationship as { type?: string; data?: { childAddresses?: unknown[]; parentAddress?: unknown } } | null;
  const portfolio = details.portfolio as Portfolio;
  const listed = details.followers as Raw[];
  // Above zero as the source writes it: a balance of less than a cent is one.
  const holding = listed.filter((row) => figure(row.vaultEquity, 'vaultEquity') > 0);
  const rows = holding.map((row): DepositorRow => [
    row.user === 'Leader' ? null : address(row.user),
    usd(figure(row.vaultEquity, 'vaultEquity')),
    usd(figure(row.allTimePnl, 'allTimePnl')),
    figure(row.daysFollowing, 'daysFollowing'),
    figure(row.vaultEntryTime, 'vaultEntryTime'),
    figure(row.lockupUntil, 'lockupUntil'),
  ]);
  const depositors = rows.sort((a, b) => b[1] - a[1]);
  const series = Object.fromEntries(SERIES.map((name) => [name, seriesOf(portfolio, name)])) as VaultReading['series'];
  if (SERIES.every((name) => series[name].length === 0)) throw new Error('vaultDetails: no series');
  return {
    address: address(details.vaultAddress),
    name: leaderText(details.name),
    leader: address(details.leader),
    description: leaderText(details.description),
    leaderShare: fraction(figure(details.leaderFraction, 'leaderFraction')),
    profitShare: fraction(figure(details.leaderCommission, 'leaderCommission')),
    depositsOpen: details.allowDeposits === true,
    closesOnWithdraw: details.alwaysCloseOnWithdraw === true,
    closed: details.isClosed === true,
    inner: (relation?.type === 'parent' ? (relation.data?.childAddresses ?? []) : []).map(address),
    parent: relation?.type === 'child' && relation.data?.parentAddress ? address(relation.data.parentAddress) : null,
    series,
    perpGain30d: windowOf(seriesOf(portfolio, 'perpMonth'), 'month')?.gainUsd ?? null,
    depositors,
    leftDepositors: listed.length - depositors.length,
    followerCount: typeof details.followerCount === 'number' ? details.followerCount : null,
  };
}

/** The value of the vault: the newest point of its series, whichever window holds it. */
export function valueOf(reading: VaultReading): number {
  const last = SERIES.map((name) => reading.series[name]).filter((points) => points.length > 0).map((points) => points[points.length - 1]);
  return last.reduce((newest, point) => (point[0] > newest[0] ? point : newest))[1];
}

/**
 * What the points of a window say: gain = last gain less first; net flow = change of value less gain (deposits minus
 * withdrawals); return = product over the intervals of (1 + change of gain / value at the start of the interval) less 1,
 * never annualised. Since creation the series starts at a value of zero: no net flow and no return.
 */
export function windowOf(points: readonly SeriesPoint[], name: SeriesName): WindowFigures | null {
  if (points.length < 2) return null;
  const first = points[0];
  const last = points[points.length - 1];
  const change = last[1] - first[1];
  const gain = last[2] - first[2];
  let result: number | null = 1;
  for (let i = 1; i < points.length && result !== null; i++) {
    const base = points[i - 1][1];
    result = base > 0 ? result * (1 + (points[i][2] - points[i - 1][2]) / base) : null;
  }
  let returned = result === null ? null : fraction(result - 1);
  let reason: string | null = returned === null ? VAULTS_REASON.RETURN_NO_BASE : null;
  if (name === 'allTime') {
    returned = null;
    reason = VAULTS_REASON.SINCE_CREATION;
  } else if (returned !== null && Math.abs(gain) >= MOVEMENT_FLOOR_USD && returned * gain < 0) {
    returned = null;
    reason = VAULTS_REASON.RETURN_DISAGREES;
  }
  return {
    from: first[0],
    to: last[0],
    points: points.length,
    startUsd: usd(first[1]),
    endUsd: usd(last[1]),
    changeUsd: usd(change),
    netFlowUsd: name === 'allTime' ? null : usd(change - gain),
    netFlowReason: name === 'allTime' ? VAULTS_REASON.SINCE_CREATION : null,
    gainUsd: usd(gain),
    return: returned,
    returnReason: reason,
  };
}

/**
 * The largest fall of the cumulative gain from an earlier peak (dollars), and the same in percent on the compounded index
 * of the intervals while that index has a base. A withdrawal is never a fall. A lower bound: the points are days apart.
 */
export function drawdownOf(points: readonly SeriesPoint[]): DrawdownFigures | null {
  if (points.length < 2) return null;
  let peak = 0;
  let worst = { usd: 0, peak: 0, trough: 0 };
  const curve = points.map((point, i): [number, number] => {
    if (point[2] > points[peak][2]) peak = i;
    const fall = point[2] - points[peak][2];
    if (fall < worst.usd) worst = { usd: fall, peak, trough: i };
    return [point[0], usd(fall)];
  });
  let index = 1;
  let top = { value: 1, at: 0 };
  let share = { value: 0, peak: 0, trough: 0 };
  let lostAt: DrawdownFigures['lostEverything'] = null;
  for (let i = 1; i < points.length; i++) {
    const base = points[i - 1][1];
    if (base > 0) index = Math.max(0, index * (1 + (points[i][2] - points[i - 1][2]) / base));
    if (index <= 0) {
      lostAt = { at: points[i][0], heldUsd: usd(base) };
      break;
    }
    if (index > top.value) top = { value: index, at: i };
    const fall = index / top.value - 1;
    if (fall < share.value) share = { value: fall, peak: top.at, trough: i };
  }
  return {
    largestFallUsd: usd(worst.usd),
    peakAt: worst.usd < 0 ? points[worst.peak][0] : null,
    troughAt: worst.usd < 0 ? points[worst.trough][0] : null,
    nowUsd: curve[curve.length - 1][1],
    fallShare: lostAt ? null : fraction(share.value),
    sharePeakAt: !lostAt && share.value < 0 ? points[share.peak][0] : null,
    shareTroughAt: !lostAt && share.value < 0 ? points[share.trough][0] : null,
    lostEverything: lostAt,
    largestGapDays: Math.round(Math.max(...points.slice(1).map((point, i) => point[0] - points[i][0])) / 8_640_000) / 10,
    curve,
  };
}

/**
 * Are the listed depositors all of them? Hyperliquid gives a list and no total. When the listed balances add up to the
 * value of the vault, nobody is missing; else the list is partial and the total is not known.
 */
export function listIsComplete(reading: VaultReading): boolean {
  const value = valueOf(reading);
  const listed = sumOf(reading.depositors, (row) => row[1]);
  return Math.abs(value - listed) <= Math.max(0.05, value * COMPLETE_LIST_TOLERANCE);
}

/** What the lists keep of a reading. */
export interface VaultSummary {
  readAt: number;
  value: number;
  closed: boolean;
  depositsOpen: boolean;
  leaderShare: number;
  /** Null: the vault has no point in that window. */
  windows: Record<VaultWindow, { flow: number; gain: number; ret: number | null; why: string | null } | null>;
  /** The deepest fall of the 30 days (0 to -1, everything lost) and the average hours between their points. Absent from a reading kept before it was written. */
  monthFall?: { share: number; hours: number } | null;
  gainAll: number;
}
function monthFallOf(points: readonly SeriesPoint[]): NonNullable<VaultSummary['monthFall']> | null {
  const fall = drawdownOf(points);
  if (!fall) return null;
  const hours = (points[points.length - 1][0] - points[0][0]) / 3_600_000 / (points.length - 1);
  return { share: fall.lostEverything ? -1 : (fall.fallShare ?? 0), hours: Math.round(hours * 10) / 10 };
}
export function summaryOf(reading: VaultReading, readAt: number): VaultSummary {
  const windows = Object.fromEntries(
    WINDOWS.map((name) => {
      const w = windowOf(reading.series[name], name);
      return [name, w && { flow: w.netFlowUsd ?? 0, gain: w.gainUsd, ret: w.return, why: w.returnReason }];
    })
  ) as VaultSummary['windows'];
  return {
    readAt,
    value: valueOf(reading),
    closed: reading.closed,
    depositsOpen: reading.depositsOpen,
    leaderShare: reading.leaderShare,
    windows,
    monthFall: monthFallOf(reading.series.month),
    gainAll: windowOf(reading.series.allTime, 'allTime')?.gainUsd ?? 0,
  };
}
