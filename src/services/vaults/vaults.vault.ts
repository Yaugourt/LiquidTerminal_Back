import { DESCRIPTION_MAX_CHARS, GAP_FLOOR_USD, LEDGER_EVENTS_SHOWN, LOCKUP_DAYS, POSITIONS_SHOWN, SAME_LEADER_SHOWN, VISIT_ACCOUNT_CADENCE, VISIT_DETAIL_CADENCE, VISIT_LEDGER_CADENCE, READ_STALE_MS } from '../../constants/vaults';
import { VAULTS_REASON } from '../../contracts/vaults/status';
import type { VaultPage } from '../../contracts/vaults/vault';
import type { PerpAccount } from './vaults.accounts';
import { makeBlock, pageOf, partOf, type Copy } from './vaults.blocks';
import { listPart, type Directory, type DirectoryRow } from './vaults.directory';
import { ledgerWindows } from './vaults.inputs';
import { LEDGER_KINDS, type LedgerCopy } from './vaults.ledger';
import { sumOf, usd } from './vaults.numbers';
import { bookOf, depositorsOf, historyOf } from './vaults.panels';
import { drawdownOf, valueOf, windowOf, WINDOWS, type VaultReading } from './vaults.reading';

/** The three reads of a visit. `queued`: a read was refused for want of request weight and will be tried again. */
export interface VisitInputs {
  detail: Copy<VaultReading> | null;
  account: Copy<PerpAccount> | null;
  ledger: Copy<LedgerCopy> | null;
  queued: { detail: boolean; account: boolean; ledger: boolean };
}

export function buildVault(row: DirectoryRow, directory: Directory, visit: VisitInputs, now: number): VaultPage {
  const list = listPart(directory, now);
  const missing = (input: keyof VisitInputs['queued'], reason: string) => (visit.queued[input] ? VAULTS_REASON.READ_QUEUED : reason);
  const detail = partOf(visit.detail, VISIT_DETAIL_CADENCE, now, missing('detail', VAULTS_REASON.VAULT_NO_DATA));
  const account = partOf(visit.account, VISIT_ACCOUNT_CADENCE, now, missing('account', VAULTS_REASON.ACCOUNTS_NO_DATA));
  const ledger = partOf(visit.ledger, VISIT_LEDGER_CADENCE, now, missing('ledger', VAULTS_REASON.LEDGER_NO_DATA));
  const reading = visit.detail?.data ?? null;
  // The same rule as the lists: the vault's own reading while it is fresh, else the list.
  const fresh = reading !== null && now - visit.detail!.readAt <= READ_STALE_MS;
  const closed = row.closed || reading?.closed === true;
  const gain = (name: 'day' | 'week' | 'month' | 'allTime'): number | null => (fresh ? (windowOf(reading!.series[name], name)?.gainUsd ?? null) : (row.gains?.[name] ?? null));

  const blocks = {
    identity: makeBlock([fresh ? detail : list], fresh ? [] : [detail], () => ({
      address: row.address,
      name: reading?.name ?? row.name,
      leader: row.leader,
      createdAt: row.createdAt,
      closed,
      depositsOpen: closed ? null : (reading?.depositsOpen ?? null),
      valueUsd: fresh ? valueOf(reading!) : row.value,
      gains: { dayUsd: gain('day'), weekUsd: gain('week'), monthUsd: gain('month'), sinceCreationUsd: gain('allTime') },
      from: fresh ? ('reading' as const) : ('list' as const),
    })),
    history: makeBlock([detail], [], () => historyOf(reading!)),
    drawdown: makeBlock([detail], [], () => drawdownOf(reading!.series.allTime)),
    terms: makeBlock([detail], [], () => {
      const text = [...reading!.description];
      return {
        leaderShare: reading!.leaderShare,
        profitShare: reading!.profitShare,
        lockupDays: LOCKUP_DAYS.user,
        closesOnWithdraw: reading!.closesOnWithdraw,
        description: text.length === 0 ? null : text.slice(0, DESCRIPTION_MAX_CHARS).join(''),
        descriptionCut: text.length > DESCRIPTION_MAX_CHARS,
      };
    }),
    depositors: makeBlock([detail], [], () => depositorsOf(reading!, visit.detail!.readAt)),
    positions: makeBlock([account], [detail], () => {
      const gap = reading ? usd(valueOf(reading) - visit.account!.data.value) : 0;
      return { ...bookOf([visit.account!.data], POSITIONS_SHOWN), gapWithVaultUsd: Math.abs(gap) >= GAP_FLOOR_USD ? gap : null };
    }),
    flows: makeBlock([detail, ledger], [], (flag) => {
      const copy = visit.ledger!;
      if (copy.data.cut) flag(VAULTS_REASON.LEDGER_CUT);
      const windows = ledgerWindows(copy, reading!);
      const series = Object.fromEntries(
        WINDOWS.map((name) => {
          const derived = windowOf(reading!.series[name], name)?.netFlowUsd ?? null;
          const read = windows[name];
          // Comparable only when the ledger was read up to the last point of the series.
          const whole = read !== null && read.to === reading!.series[name][reading!.series[name].length - 1][0];
          return [name, derived !== null && whole && Math.abs(derived - read.netUsd) >= GAP_FLOOR_USD ? derived : null];
        })
      ) as { day: number | null; week: number | null; month: number | null };
      return {
        windows,
        seriesNetUsd: series,
        events: {
          since: copy.data.since,
          total: copy.data.events.length,
          rows: copy.data.events
            .slice(-LEDGER_EVENTS_SHOWN)
            .reverse()
            .map(([at, kind, amount, address]) => ({ at, kind: LEDGER_KINDS[kind], usd: amount, address })),
        },
      };
    }),
    sameLeader: makeBlock([list], [], () => {
      const others = (rows: readonly DirectoryRow[]) => rows.filter((other) => other.leader === row.leader && other.address !== row.address);
      const shown = (rows: readonly DirectoryRow[]) => rows.slice(0, SAME_LEADER_SHOWN).map(({ address, name, value, createdAt }) => ({ address, name, valueUsd: value, createdAt }));
      const open = others(directory.open);
      const gone = others(directory.closed);
      return { leader: row.leader, open: { vaults: open.length, usd: usd(sumOf(open, (other) => other.value)), rows: shown(open) }, closed: { vaults: gone.length, rows: shown(gone) } };
    }),
  };
  return { kind: 'user', page: pageOf(blocks, directory.fileAt), ...blocks };
}
