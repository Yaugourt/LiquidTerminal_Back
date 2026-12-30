import {
  HIP3_AUCTION_FLOOR_HYPE,
  HIP3_AUCTION_FORMULA_TOLERANCE_HYPE,
  HIP3_AUCTION_HISTORY_CATCH_UPS,
  HIP3_AUCTION_HISTORY_LIMIT,
  HIP3_AUCTION_HISTORY_SAFETY_MS,
  HIP3_AUCTION_HISTORY_STALE_AFTER_MS,
  HIP3_AUCTION_START_FACTOR,
  HIP3_AUCTION_STALE_AFTER_MS,
} from '../../constants/hip3';
import type {
  RegistrationCauses,
  RegistrationsByDex,
  AuctionCopy,
  AuctionCurrent,
  AuctionHistoryCopy,
  AuctionHistoryData,
  AuctionHistoryRow,
  AuctionHistoryStats,
  AuctionLastCleared,
  AuctionOutcome,
  AuctionPastRow,
  AuctionRibbon,
  AuctionSlot,
  AuctionState,
  AuctionStatus,
} from '../../contracts/hip3/auctions';
import { HIP3_REASON } from '../../contracts/hip3/status';
import type { Block } from '../../contracts/perps/overview';
import { block, missingPart, type Part } from '../perps/perps.overview';
import { num, providerTimeMs } from './hip3-universe.core';
import type { Hip3RegistrationsByMonth, RegistrationWindow } from '../../contracts/hip3/registrations';
import {
  registrationCauses,
  registrationsByDex,
  registrationsByMonth,
  registrationsHealth,
  registrationsOverviewData,
  registrationsTruncated,
  registrationsWindowStart,
  type RegistrationsView,
} from './hip3.registrations';

/*
 * The HIP-3 deploy auction, pure: the price rule, the parsers of the two sources, the figures over the past slots and
 * the blocks the routes serve. No I/O, no clock but the one given. What the sources return right after a slot is
 * taken or expires has never been recorded, so every case the recordings do not prove falls to a state the answer
 * names (`ended_unknown`, a `partial` block with a reason), never to a figure.
 */

const SECOND_MS = 1_000;

/** The slot Hyperliquid reports, in the contract's units. */
export function auctionSlotOf(state: AuctionState): AuctionSlot {
  const startsAt = state.startTimeSeconds * SECOND_MS;
  return {
    startsAt,
    endsAt: startsAt + state.durationSeconds * SECOND_MS,
    durationS: state.durationSeconds,
    startGasHype: state.startGasHype,
    floorHype: HIP3_AUCTION_FLOOR_HYPE,
  };
}

/**
 * The price of the auction at `atMs`: a straight line from the start price at the start of the slot down to the
 * floor at its end (`start - (start - floor) x elapsed / duration`), clamped at both ends. Before the start it is the
 * start price and after the end the floor: the rule says nothing of those moments, a caller that cares checks the
 * clock itself. A start price under the floor stays where it is (the price never rises).
 */
export function auctionPriceAt(slot: AuctionSlot, atMs: number): number {
  const durationMs = slot.durationS * SECOND_MS;
  const elapsed = Math.min(Math.max(atMs - slot.startsAt, 0), durationMs);
  return slot.startGasHype - Math.max(slot.startGasHype - slot.floorHype, 0) * (elapsed / durationMs);
}

/** The rule's price at a read next to Hyperliquid's own `currentGas` of that read. */
export interface FormulaCheck {
  computedHype: number;
  hlHype: number | null;
  /** Computed minus Hyperliquid's, null when Hyperliquid gave no price. */
  gapHype: number | null;
  /** The two differ by more than `HIP3_AUCTION_FORMULA_TOLERANCE_HYPE`: the rule is not what Hyperliquid computes (any more). */
  flagged: boolean;
}

/** Compares the rule with the source at the moment of a read. */
export function checkAuctionFormula(slot: AuctionSlot, hlCurrentGasHype: number | null, readAt: number): FormulaCheck {
  const computedHype = auctionPriceAt(slot, readAt);
  const gapHype = hlCurrentGasHype === null ? null : computedHype - hlCurrentGasHype;
  return { computedHype, hlHype: hlCurrentGasHype, gapHype, flagged: gapHype !== null && Math.abs(gapHype) > HIP3_AUCTION_FORMULA_TOLERANCE_HYPE };
}

/** What the slot after one that ended starts at: twice the price it was taken at, or the floor when nobody took it. */
export function nextStartPriceHype(outcome: AuctionOutcome, clearedPriceHype: number | null): number | null {
  if (outcome === 'expired') return HIP3_AUCTION_FLOOR_HYPE;
  return clearedPriceHype === null ? null : clearedPriceHype * HIP3_AUCTION_START_FACTOR;
}

/**
 * The time a taker came, in seconds from the start: `(start - cleared) / (start - floor) x duration`. It holds only if
 * the price fell in a straight line (the answers say it is worked out, not read). Null when the slot starts at the
 * floor (it does not fall, any time would do) or the figures cannot come from the line.
 */
export function takenAfterSeconds(startPriceHype: number, clearedPriceHype: number, durationS: number): number | null {
  const span = startPriceHype - HIP3_AUCTION_FLOOR_HYPE;
  if (span <= 0) return null;
  const fraction = (startPriceHype - clearedPriceHype) / span;
  return fraction >= 0 && fraction <= 1 ? Math.round(fraction * durationS) : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const positive = (value: unknown): number | null => {
  const n = num(value);
  return n !== null && n > 0 ? n : null;
};

/**
 * Hyperliquid's `perpDeployAuctionStatus`: `{ startTimeSeconds, durationSeconds, startGas, currentGas, endGas }`, the
 * gas figures as strings. Null when it is not that (a number missing, a start price that is not positive): the loop
 * then keeps its last copy instead of a guess.
 */
export function parseAuctionState(raw: unknown): AuctionState | null {
  if (!isRecord(raw)) return null;
  const startTimeSeconds = positive(raw.startTimeSeconds);
  const durationSeconds = positive(raw.durationSeconds);
  const startGasHype = positive(raw.startGas);
  if (startTimeSeconds === null || durationSeconds === null || startGasHype === null) return null;
  if (!Number.isInteger(startTimeSeconds) || !Number.isInteger(durationSeconds)) return null;
  return { startTimeSeconds, durationSeconds, startGasHype, currentGasHype: num(raw.currentGas), endGasHype: num(raw.endGas) };
}

/**
 * One row of the data indexer's `/hip3/auctions/history`: `auction_id` is the slot's start in seconds (a string), `time`
 * its end (no zone, UTC), `status` `closed` or `expired`. Null when a field is not what it should be, a closed slot
 * has no positive cleared price, or `time` is not the start plus the duration (the reading of the two fields would then be wrong
 * for this row): the row is counted as unread, not shown. An expired slot never gets a cleared price, whatever
 * the source writes in its own field (0 on the four recorded).
 */
export function parseAuctionHistoryRow(raw: unknown): AuctionHistoryRow | null {
  if (!isRecord(raw)) return null;
  const startSeconds = positive(raw.auction_id);
  const durationS = positive(raw.duration_seconds);
  const startPriceHype = positive(raw.start_px);
  const endedAt = providerTimeMs(raw.time);
  const status = raw.status;
  if (startSeconds === null || durationS === null || startPriceHype === null || endedAt === null) return null;
  if (!Number.isInteger(startSeconds) || !Number.isInteger(durationS) || (status !== 'closed' && status !== 'expired')) return null;
  const startedAt = startSeconds * SECOND_MS;
  if (Math.abs(endedAt - (startedAt + durationS * SECOND_MS)) > SECOND_MS) return null;
  const clearedPriceHype = status === 'closed' ? positive(raw.cleared_px) : null;
  if (status === 'closed' && clearedPriceHype === null) return null;
  const winner = typeof raw.winner === 'string' && raw.winner.trim() !== '' ? raw.winner.trim().toLowerCase() : null;
  const market = typeof raw.coin === 'string' && raw.coin.trim() !== '' ? raw.coin.trim() : null;
  return { startedAt, endedAt, durationS, startPriceHype, status, clearedPriceHype, winner, market };
}

/**
 * The history of one read of the data indexer: the rows the loop keeps (the newest first, one per slot, at most the
 * size of the read), the count of those it could not read. Throws when the answer is not a list or holds no readable
 * row: the loop then keeps the history it has, an empty list never replaces a good one.
 */
export function buildAuctionHistory(answer: unknown, readAt: number, forSlotStart: number, catchUps: number): AuctionHistoryCopy {
  if (!Array.isArray(answer)) throw new Error('the auction history is not a list');
  const bySlot = new Map<number, AuctionHistoryRow>();
  let unreadRows = 0;
  for (const raw of answer as unknown[]) {
    const row = parseAuctionHistoryRow(raw);
    if (!row) unreadRows += 1;
    else if (!bySlot.has(row.startedAt)) bySlot.set(row.startedAt, row);
  }
  if (bySlot.size === 0) throw new Error(`the auction history holds no row this version can read (${answer.length} rows, ${unreadRows} unreadable)`);
  const rows = [...bySlot.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, HIP3_AUCTION_HISTORY_LIMIT);
  return { readAt, forSlotStart, catchUps, feedRows: answer.length, unreadRows, rows };
}

/** The slot that ended just before `startSeconds` is the newest row of the history, as the recorded 31 hours spacing says it must be. */
export function historyHasPreviousSlot(history: AuctionHistoryCopy, startSeconds: number): boolean {
  return history.rows.length > 0 && history.rows[0].endedAt >= startSeconds * SECOND_MS - SECOND_MS;
}

/**
 * Whether the history is due: no copy yet, a new slot began since it was read, the safety interval passed, or the
 * slot that just ended is still not in it (read again every 15 minutes, at most 8 times per slot, so a provider that
 * lags the chain is caught up with and one that never lists the slot is not asked for ever). Its own retry delay
 * after a failure is the loop's, not decided here.
 */
export function historyDue(history: AuctionHistoryCopy | null, startSeconds: number, now: number, catchUpEveryMs: number): boolean {
  if (!history) return true;
  if (history.forSlotStart !== startSeconds) return true;
  if (now - history.readAt >= HIP3_AUCTION_HISTORY_SAFETY_MS) return true;
  return !historyHasPreviousSlot(history, startSeconds) && history.catchUps < HIP3_AUCTION_HISTORY_CATCH_UPS && now - history.readAt >= catchUpEveryMs;
}

/** The middle of the values, the mean of the two middle ones for an even number; null when there is none. */
export const medianOf = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** The rows as the answer gives them, with the time a taker came worked out from the price. */
export function pastRowsOf(rows: readonly AuctionHistoryRow[]): AuctionPastRow[] {
  return rows.map((row) => ({
    ...row,
    takenAfterS: row.clearedPriceHype === null ? null : takenAfterSeconds(row.startPriceHype, row.clearedPriceHype, row.durationS),
    takenAfterEstimated: true as const,
  }));
}

/** Counts and figures over the closed slots among `rows`. */
export function auctionHistoryStats(rows: readonly AuctionPastRow[]): AuctionHistoryStats {
  const closed = rows.filter((row) => row.status === 'closed' && row.clearedPriceHype !== null);
  const highest = closed.reduce<AuctionPastRow | null>((best, row) => (best === null || (row.clearedPriceHype as number) > (best.clearedPriceHype as number) ? row : best), null);
  const waits = closed.flatMap((row) => (row.takenAfterS === null ? [] : [row.takenAfterS]));
  const median = medianOf(waits);
  return {
    closed: closed.length,
    expired: rows.length - closed.length,
    medianClearedHype: medianOf(closed.map((row) => row.clearedPriceHype as number)),
    highestCleared: highest === null ? null : { priceHype: highest.clearedPriceHype as number, endedAt: highest.endedAt },
    medianTakenAfterS: median === null ? null : Math.round(median),
  };
}

/** The latest slot that found a taker (the history is newest first). */
export function lastClearedOf(history: AuctionHistoryCopy | null): AuctionLastCleared | null {
  const row = history?.rows.find((entry) => entry.status === 'closed' && entry.clearedPriceHype !== null);
  return row && row.clearedPriceHype !== null ? { priceHype: row.clearedPriceHype, endedAt: row.endedAt } : null;
}

/** What the answer is made from: the copy the loop keeps (null when there is none), and whether the past auctions are switched on. */
export interface AuctionInput {
  copy: AuctionCopy | null;
  historyEnabled: boolean;
  now: number;
}

const stateAnomalies = (copy: AuctionCopy, check: FormulaCheck, slot: AuctionSlot): string[] => {
  const reasons: string[] = [];
  if (check.flagged) reasons.push(HIP3_REASON.AUCTION_FORMULA_GAP);
  if (copy.state.endGasHype !== null || copy.readAt >= slot.endsAt) reasons.push(HIP3_REASON.AUCTION_STATE_ENDED);
  return reasons;
};

/** The state as an input of the `current` block: `unavailable` with no copy, `stale` past three reads, `partial` when a case no recording proves arises. */
function statePart(copy: AuctionCopy | null, now: number): Part {
  if (!copy) return missingPart(HIP3_REASON.AUCTION_NO_COPY);
  const slot = auctionSlotOf(copy.state);
  const check = checkAuctionFormula(slot, copy.state.currentGasHype, copy.readAt);
  const reasons = stateAnomalies(copy, check, slot);
  if (now >= slot.endsAt && !reasons.includes(HIP3_REASON.AUCTION_STATE_ENDED)) reasons.push(HIP3_REASON.AUCTION_SLOT_ENDED_UNREAD);
  const stale = now - copy.readAt > HIP3_AUCTION_STALE_AFTER_MS;
  if (stale) reasons.push(HIP3_REASON.AUCTION_STALE);
  const status = reasons.some((reason) => reason !== HIP3_REASON.AUCTION_STALE) ? 'partial' : stale ? 'stale' : 'ok';
  return { status, readAt: copy.readAt, source: [copy.source ?? 'hyperliquid'], reasons };
}

/**
 * The past auctions as an input: `unavailable` when switched off or never read, `stale` past two safety intervals,
 * `partial` when rows were unreadable or the slot just before the current one is not in them yet.
 */
function historyPart(input: AuctionInput): Part {
  if (!input.historyEnabled) return missingPart(HIP3_REASON.AUCTION_HISTORY_OFF);
  const history = input.copy?.history ?? null;
  if (!history) return missingPart(HIP3_REASON.AUCTION_HISTORY_NO_COPY);
  const reasons: string[] = [];
  const stale = input.now - history.readAt > HIP3_AUCTION_HISTORY_STALE_AFTER_MS;
  if (stale) reasons.push(HIP3_REASON.AUCTION_HISTORY_STALE);
  if (history.unreadRows > 0) reasons.push(HIP3_REASON.AUCTION_HISTORY_ROWS_UNREAD);
  const behind = input.copy !== null && !historyHasPreviousSlot(history, input.copy.state.startTimeSeconds);
  if (behind) reasons.push(HIP3_REASON.AUCTION_HISTORY_BEHIND);
  const status = history.unreadRows > 0 || behind ? 'partial' : stale ? 'stale' : 'ok';
  return { status, readAt: history.readAt, source: ['hypedexer'], reasons };
}

/** The history the answer may use: none when the section's own switch for it is off. */
const usableHistory = (input: AuctionInput): AuctionHistoryCopy | null => (input.historyEnabled ? input.copy?.history ?? null : null);

/** How the slot of the copy stands, from the history's row for this very slot and the clock. */
function statusOf(copy: AuctionCopy, slot: AuctionSlot, row: AuctionHistoryRow | null, now: number): AuctionStatus {
  if (row) return row.status;
  return copy.state.endGasHype !== null || copy.readAt >= slot.endsAt || now >= slot.endsAt ? 'ended_unknown' : 'open';
}

/** The data of `current`; the copy must exist. */
function currentData(input: AuctionInput, copy: AuctionCopy): AuctionCurrent {
  const history = usableHistory(input);
  const slot = auctionSlotOf(copy.state);
  const check = checkAuctionFormula(slot, copy.state.currentGasHype, copy.readAt);
  const row = history?.rows.find((entry) => entry.startedAt === slot.startsAt) ?? null;
  const status = statusOf(copy, slot, row, input.now);
  const stateEnded = copy.state.endGasHype !== null || copy.readAt >= slot.endsAt;
  // The price at the read is the rule's, or Hyperliquid's own number when the two disagree; none once Hyperliquid reports the slot over.
  const priceAtReadHype = stateEnded ? null : check.flagged ? check.hlHype : check.computedHype;
  const cleared = row?.status === 'closed' && row.clearedPriceHype !== null ? { priceHype: row.clearedPriceHype, takenAfterS: takenAfterSeconds(row.startPriceHype, row.clearedPriceHype, row.durationS), takenAfterEstimated: true as const } : null;
  return {
    slot,
    status,
    priceAtReadHype,
    hlCurrentGasHype: check.hlHype,
    formulaGapHype: check.gapHype,
    endGasHype: copy.state.endGasHype,
    timeLeftAtReadS: Math.max(0, Math.floor((slot.endsAt - copy.readAt) / SECOND_MS)),
    cleared,
    next: {
      startsAt: slot.endsAt,
      startIfTakenAtReadHype: priceAtReadHype === null ? null : priceAtReadHype * HIP3_AUCTION_START_FACTOR,
      startIfExpiredHype: HIP3_AUCTION_FLOOR_HYPE,
      startHype: row ? nextStartPriceHype(row.status, row.clearedPriceHype) : null,
    },
    lastCleared: lastClearedOf(history),
  };
}

/**
 * The current auction, for the `current` block of `GET /hip3/auctions` and the `auction` block of the Overview. It
 * stands on Hyperliquid's read alone: the past auctions only fill `lastCleared`, `cleared` and the status of a slot
 * that ended, and switching them off or losing them changes none of the block's status.
 */
export function auctionCurrentBlock(input: AuctionInput): Block<AuctionCurrent> {
  return block([statePart(input.copy, input.now)], () => currentData(input, input.copy as AuctionCopy));
}

/** The `history` block: the newest `size` slots and the figures over them. */
export function auctionHistoryBlock(input: AuctionInput, size: number): Block<AuctionHistoryData> {
  const history = usableHistory(input);
  return block([historyPart(input)], () => {
    const rows = pastRowsOf((history as AuctionHistoryCopy).rows.slice(0, size));
    return { rows, stats: auctionHistoryStats(rows), unreadRows: (history as AuctionHistoryCopy).unreadRows };
  });
}

/** The registrations digest as an input of the ribbon. */
function registrationsPart(view: RegistrationsView | null, now: number): Part {
  if (!view) return missingPart(HIP3_REASON.REGISTRATIONS_NO_COPY);
  const health = registrationsHealth(view, now, view.droppedRows > 0);
  return { status: health.status, readAt: view.readAt, source: ['liquidterminal'], reasons: health.reasons };
}

/** The `ribbon` block: the price and the clock of the current slot, what the past slots cleared at, the last 30 days of registrations. Each cell is null when its input is missing. */
export function auctionRibbonBlock(input: AuctionInput, registrations: RegistrationsView | null, size: number): Block<AuctionRibbon> {
  const parts = [statePart(input.copy, input.now), historyPart(input), registrationsPart(registrations, input.now)];
  return block(parts, () => {
    const current = input.copy ? currentData(input, input.copy) : null;
    const history = usableHistory(input);
    const stats = history ? auctionHistoryStats(pastRowsOf(history.rows.slice(0, size))) : null;
    const counts = registrations ? registrationsOverviewData(registrations).counts : null;
    return {
      slot: current?.slot ?? null,
      priceAtReadHype: current?.priceAtReadHype ?? null,
      timeLeftAtReadS: current?.timeLeftAtReadS ?? null,
      lastCleared: lastClearedOf(history),
      medianClearedHype: stats?.medianClearedHype ?? null,
      closed: stats?.closed ?? null,
      expired: stats?.expired ?? null,
      registered30d: counts?.registered30d ?? null,
      failed30d: counts?.failed30d ?? null,
    };
  });
}

/** The digest as an input of a block over one window: `partial` when the window reaches back to attempts the digest dropped. */
function windowPart(view: RegistrationsView | null, now: number, window: RegistrationWindow): Part {
  if (!view) return missingPart(HIP3_REASON.REGISTRATIONS_NO_COPY);
  const health = registrationsHealth(view, now, registrationsTruncated(view, registrationsWindowStart(view, window)));
  return { status: health.status, readAt: view.readAt, source: ['liquidterminal'], reasons: health.reasons };
}

/** The `byDex` block: the registrations of the window by DEX, from the registrations digest. */
export function registrationsByDexBlock(view: RegistrationsView | null, now: number, window: RegistrationWindow): Block<RegistrationsByDex> {
  return block([windowPart(view, now, window)], () => registrationsByDex(view as RegistrationsView, window));
}

/** The `causes` block: the failed attempts of the window by cause and group, from the registrations digest. */
export function registrationCausesBlock(view: RegistrationsView | null, now: number, window: RegistrationWindow): Block<RegistrationCauses> {
  return block([windowPart(view, now, window)], () => registrationCauses(view as RegistrationsView, window));
}

/** The `registrationsByMonth` block: every attempt the digest keeps, by month, whatever the window. */
export function registrationsByMonthBlock(view: RegistrationsView | null, now: number): Block<Hip3RegistrationsByMonth> {
  return block([windowPart(view, now, 'all')], () => registrationsByMonth(view as RegistrationsView));
}
