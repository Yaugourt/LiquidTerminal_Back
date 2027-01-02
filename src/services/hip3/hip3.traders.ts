import { HIP3_TRADERS_ACTIVE_S, HIP3_TRADERS_HALTED_S, HIP3_TRADERS_KEPT_MAX_S, HIP3_TRADERS_STALE_AFTER_PERIODS } from '../../constants/hip3';
import { HIP3_TRADERS_WINDOW, type Hip3TradersData, type Hip3TradersView } from '../../contracts/hip3/traders';
import { HIP3_REASON } from '../../contracts/hip3/status';
import type { Block } from '../../contracts/perps/overview';
import { readHip3ProviderRows } from '../perps/perps.positioning';
import { block, missingPart, type Part } from '../perps/perps.overview';
import { ageStatus } from '../perps/perps.reference';

/*
 * The top traders of one HIP-3 DEX, without any I/O: the provider's answer in, the view the scheduler keeps and the
 * block of the route out. The rules that make it honest (what the window is, what the zero address is, what a rank
 * is) are written in `src/contracts/hip3/traders.ts` and pinned by tests.
 */

/** The address the provider uses for fills it attributes to nobody. Not a wallet. */
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/**
 * The view of one DEX from the provider's answer to `/hip3/leaderboard?dex_id=`. The rows are read by the parser of the
 * Positioning ranking (`readHip3ProviderRows`), so there is one parser of this endpoint; what is added here is the zero
 * address flag. Throws, so that the scheduler keeps the last value and tries again later, when the answer is not a list
 * at all, or is a list of which not one row can be read (the provider changed its shape: showing nothing is
 * honest, showing a ranking read from nowhere is not). A list with no row is an answer: the DEX has no trader.
 */
export function tradersViewOf(dex: string, answer: unknown): Hip3TradersView {
  const read = readHip3ProviderRows(answer);
  if (read === null) throw new Error('The HIP-3 leaderboard answer is not a list');
  if (read.rows.length === 0 && read.unread > 0) throw new Error('The HIP-3 leaderboard has no readable row');
  return { dex, rows: read.rows.map((row) => ({ ...row, zeroAddress: row.address === ZERO_ADDRESS })), unreadRows: read.unread };
}

/** Whether a DEX trades, as far as the market snapshot says (null when it cannot say). */
export type TradersDexStatus = 'active' | 'halted' | null;

/** Seconds between two reads of a DEX while its page is open: the halted ones are read less often. A status nobody knows is read as active, which is the dearer and the safer answer. */
export const tradersPeriodS = (status: TradersDexStatus): number => (status === 'halted' ? HIP3_TRADERS_HALTED_S : HIP3_TRADERS_ACTIVE_S);

/** A copy older than this (ms) is `stale`: two periods, but never beyond what the scheduler keeps (past that the value is gone, and the route says it is warming). */
export const tradersStaleAfterMs = (status: TradersDexStatus): number => Math.min(HIP3_TRADERS_STALE_AFTER_PERIODS * tradersPeriodS(status), HIP3_TRADERS_KEPT_MAX_S) * 1000;

/** What a reader gets of a view: its value and when the scheduler computed it. */
export interface TradersCopy {
  view: Hip3TradersView;
  computedAt: number;
}

/**
 * The `traders` block. Switched off, or no copy yet: `unavailable` with its reason and no data. A copy: `ok`, or
 * `stale` once older than `tradersStaleAfterMs` (the data indexer has not answered since, the rows are the last
 * ones read). Rows the version could not read, or a DEX the provider ranks nobody on, make it `partial` with their
 * reason, and the rows that are there are served; an empty list is never filled in.
 */
export function tradersBlock(copy: TradersCopy | null, enabled: boolean, status: TradersDexStatus, now: number): Block<Hip3TradersData> {
  if (!enabled) return { status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.TRADERS_OFF], data: null };
  if (!copy) return { status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.TRADERS_NO_COPY], data: null };
  const age = ageStatus(copy.computedAt, now, tradersStaleAfterMs(status));
  const part: Part = { status: age, readAt: copy.computedAt, source: ['hypedexer'], reasons: age === 'stale' ? [HIP3_REASON.TRADERS_STALE] : [] };
  const optional: Part[] = [];
  if (copy.view.rows.length === 0 && copy.view.unreadRows === 0) optional.push(missingPart(HIP3_REASON.TRADERS_NONE));
  if (copy.view.unreadRows > 0) optional.push(missingPart(HIP3_REASON.TRADERS_ROWS_UNREAD));
  return block([part], () => ({ window: HIP3_TRADERS_WINDOW, rows: copy.view.rows, unreadRows: copy.view.unreadRows }), optional);
}
