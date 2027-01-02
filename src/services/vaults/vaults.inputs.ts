import { HLP_CADENCE, HLP_LEDGER_CADENCE } from '../../constants/vaults';
import type { LedgerWindow, ValueHistory } from '../../contracts/vaults/shared';
import { VAULTS_REASON } from '../../contracts/vaults/status';
import type { PerpAccount } from './vaults.accounts';
import { partOf, type Copy, type Part } from './vaults.blocks';
import type { Directory } from './vaults.directory';
import { ledgerThrough, ledgerWindow, type LedgerCopy } from './vaults.ledger';
import { historyOf } from './vaults.panels';
import { WINDOWS, type VaultReading, type VaultWindow } from './vaults.reading';

/** An inner vault of HLP, from its own `vaultDetails`. */
export interface InnerVault {
  address: string;
  name: string;
  value: number;
  gain30d: number | null;
  gainAll: number | null;
}
/** USDC lent in Earn, by address. Only the inner vaults whose value is not in their perps account are asked. */
export type LentByAddress = Record<string, number>;

/** What the pages are built from; each copy has its own read time, null when there is none. */
export interface VaultsInputs {
  now: number;
  directory: Directory | null;
  hlp: Copy<VaultReading> | null;
  hlpLedger: Copy<LedgerCopy> | null;
  inner: Copy<InnerVault[]> | null;
  accounts: Copy<PerpAccount[]> | null;
  earn: Copy<LentByAddress> | null;
}

export const hlpPart = (inputs: VaultsInputs): Part => partOf(inputs.hlp, HLP_CADENCE, inputs.now, VAULTS_REASON.HLP_NO_DATA);
export const hlpLedgerPart = (inputs: VaultsInputs): Part => partOf(inputs.hlpLedger, HLP_LEDGER_CADENCE, inputs.now, VAULTS_REASON.LEDGER_NO_DATA);

export type LedgerWindows = Record<VaultWindow, LedgerWindow | null>;
/** The flows of the three windows, between the bounds of the value series (and never past what the ledger was read to). */
export function ledgerWindows(ledger: Copy<LedgerCopy>, reading: VaultReading): LedgerWindows {
  const through = ledgerThrough(ledger.data, ledger.readAt);
  return Object.fromEntries(
    WINDOWS.map((name) => {
      const points = reading.series[name];
      if (points.length < 2) return [name, null];
      const from = points[0][0];
      return [name, ledgerWindow(ledger.data, name, from, Math.max(from, Math.min(points[points.length - 1][0], through)))];
    })
  ) as LedgerWindows;
}

/** HLP over time, with the ONE net flow of HLP: its ledger's. */
export function hlpHistory(hlp: Copy<VaultReading>, ledger: Copy<LedgerCopy> | null): ValueHistory {
  const history = historyOf(hlp.data);
  const flows = ledger && ledgerWindows(ledger, hlp.data);
  for (const name of WINDOWS) {
    const window = history.windows[name];
    if (!window) continue;
    window.netFlowUsd = flows?.[name]?.netUsd ?? null;
    window.netFlowReason = window.netFlowUsd === null ? VAULTS_REASON.LEDGER_NO_DATA : null;
  }
  if (history.windows.allTime) history.windows.allTime.netFlowReason = VAULTS_REASON.LEDGER_30_DAYS;
  return history;
}
