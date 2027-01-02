/**
 * The Portfolio margin readings of 2026-12-18 as the section's inputs: the reserves (`allBorrowLendReserveStates` and
 * `spotMeta`, read once), 90 accounts of the 2026-12-07 scan read again (`userAbstraction`, `borrowLendUserState`,
 * `clearinghouseState`, `spotClearinghouseState`), and the reserve samples of the relay as read on 2026-12-07 (its history
 * has no public route, so it was not read again). Every figure is Hyperliquid's own; nothing here is made up.
 */
import reservesFile from './reserves-2026-12-18.json';
import accountsFile from './accounts-2026-12-18.json';
import historyFile from './history-2026-12-07.json';
import { toPmAccount, toPmReserves, type BorrowLendUserState, type ClearinghouseState, type PmAccount, type ReserveState } from '../../../src/services/portfolio-margin/portfolio-margin.service';
import type { PmAccountsCopy, PmRatiosCopy, PmReservesRead } from '../../../src/services/portfolio-margin/pm.overview';
import type { PmHistoryRead, PmRawHistoryRow } from '../../../src/services/portfolio-margin/pm.history';

interface RecordedAccount {
  address: string;
  mode: string;
  checkedAt: number;
  readAt?: number;
  borrowLendUserState?: Pick<BorrowLendUserState, 'tokenToState'>;
  clearinghouseState?: ClearinghouseState;
  portfolioMarginRatio?: string | null;
}

/** When the reserves were read: the request of a normal recording is made 5 s later. */
export const RESERVES_AT = reservesFile.readAt;
export const RECORDED_AT = RESERVES_AT + 5_000;

const names = new Map(Object.entries(reservesFile.names).map(([token, name]) => [Number(token), name]));
export const RECORDED_RESERVES = toPmReserves(reservesFile.states as [number, ReserveState][], names);

export const reservesRead = (at: number = RESERVES_AT): PmReservesRead => ({ reserves: RECORDED_RESERVES, readAt: at });

const recordedAccounts = accountsFile.accounts as RecordedAccount[];
const byToken = new Map(RECORDED_RESERVES.map((reserve) => [reserve.token, reserve]));

/** The accounts the scan would hold: the ones still in portfolio margin, each at its own read time (shifted by `shiftMs`). */
export function accountsCopy(shiftMs = 0): PmAccountsCopy {
  const accounts: PmAccount[] = recordedAccounts
    .filter((entry) => entry.mode === 'portfolioMargin' && entry.borrowLendUserState && entry.clearinghouseState && entry.readAt)
    .map((entry) =>
      toPmAccount(entry.address, { ...(entry.borrowLendUserState as BorrowLendUserState), health: '', healthFactor: null }, entry.clearinghouseState as ClearinghouseState, byToken, (entry.readAt as number) + shiftMs)
    );
  return { accounts, checked: recordedAccounts.length };
}

/** The ratios read with the accounts, as the ratio loop would hold them once switched on. */
export function ratiosCopy(enabled: boolean, shiftMs = 0): PmRatiosCopy {
  const ratios: PmRatiosCopy['ratios'] = {};
  if (enabled) {
    for (const entry of recordedAccounts) {
      const ratio = Number(entry.portfolioMarginRatio);
      if (entry.portfolioMarginRatio != null && Number.isFinite(ratio) && entry.readAt) ratios[entry.address] = { ratio, at: entry.readAt + shiftMs };
    }
  }
  return { enabled, ratios };
}

const history = historyFile.tokens as Record<string, { readAt: number; rows: PmRawHistoryRow[] }>;
/** The samples of a reserve as read on 2026-12-07; null for a token that was not read. */
export function historyRead(token: number): PmHistoryRead | null {
  const entry = history[String(token)];
  return entry ? { rows: entry.rows, readAt: entry.readAt } : null;
}
