import { HIP3_EVENTS_ANSWER_ROWS, HIP3_EVENTS_LOOK_STALE_AFTER_MS, HIP3_EVENTS_VIEW_STALE_AFTER_MS } from '../../constants/hip3.events';
import type { Hip3EventKind, Hip3EventRow, Hip3EventsData, Hip3EventsView } from '../../contracts/hip3/events';
import { HIP3_REASON } from '../../contracts/hip3/status';
import type { Block } from '../../contracts/perps/overview';
import { block, missingPart, type Part } from '../perps/perps.overview';

/*
 * What the events view says, without any I/O: the answer's block with the filters applied, and the date a DEX was
 * halted since, which the Overview and the DEX page take from the journal and from nowhere else.
 */

/** The last value of the view and the moment it was computed (epoch ms). */
export interface EventsCopy {
  view: Hip3EventsView;
  computedAt: number;
}

/** The filters of a request, the DEX already resolved against the registry. */
export interface EventsFilters {
  dex: string | null;
  kind: Hip3EventKind | null;
}

/** Whether a row belongs to a DEX, whatever the case of the code. */
const ofDex = (row: Hip3EventRow, dex: string): boolean => row.dex.toLowerCase() === dex.toLowerCase();

/**
 * The rows of the view that match the filters, newest first, at most `HIP3_EVENTS_ANSWER_ROWS`, with how many matched.
 * `spelling` writes each row's DEX in the registry's spelling.
 */
export function filterRows(view: Hip3EventsView, filters: EventsFilters, spelling: (code: string) => string): { matching: number; rows: Hip3EventRow[] } {
  const matching = view.rows.filter((row) => (filters.dex === null || ofDex(row, filters.dex)) && (filters.kind === null || row.kind === filters.kind));
  return { matching: matching.length, rows: matching.slice(0, HIP3_EVENTS_ANSWER_ROWS).map((row) => ({ ...row, dex: spelling(row.dex) })) };
}

/**
 * The `events` block. `stale` when the view was computed long ago (the database has not answered since) or when the
 * tracker has not read a copy it could trust for a while (an empty list then says nothing about the section);
 * `partial` while the tracker has not stored a first state (the journal has not begun, so an empty list means no
 * more than that).
 */
export function eventsBlock(copy: EventsCopy | null, filters: EventsFilters, spelling: (code: string) => string, now: number): Block<Hip3EventsData> {
  if (!copy) return block([missingPart(HIP3_REASON.EVENTS_NO_COPY)], () => ({ since: null, lookedAt: null, matching: 0, rows: [] }));
  const { view } = copy;
  const reasons: string[] = [];
  if (now - copy.computedAt > HIP3_EVENTS_VIEW_STALE_AFTER_MS) reasons.push(HIP3_REASON.EVENTS_STALE);
  const notLooking = view.since !== null && (view.lookedAt === null || now - view.lookedAt > HIP3_EVENTS_LOOK_STALE_AFTER_MS);
  if (notLooking) reasons.push(HIP3_REASON.EVENTS_NOT_LOOKING);
  const part: Part = { status: reasons.length > 0 ? 'stale' : 'ok', readAt: copy.computedAt, source: ['liquidterminal'], reasons };
  const optional: Part[] = view.since === null ? [missingPart(HIP3_REASON.EVENTS_NOT_STARTED)] : [];
  return block([part], () => ({ since: view.since, lookedAt: view.lookedAt, ...filterRows(view, filters, spelling) }), optional);
}

/** When a DEX was halted since, and why it is not known when it is not. */
export interface HaltedSince {
  haltedSince: number | null;
  /** Null when `haltedSince` is a date (or the DEX is not halted); else the reason the date is not given. */
  reason: string | null;
}

/**
 * The minute the journal first saw a DEX halted, for a DEX that is halted now: the DEX's latest halt or resume event is
 * a halt. Never a guess: a DEX that was already halted when the journal began (or whose halt is still within its
 * confirmation time) has no event, so it has no date and says why.
 */
export function haltedSinceOf(copy: EventsCopy | null, enabled: boolean, dex: string): HaltedSince {
  if (!enabled) return { haltedSince: null, reason: HIP3_REASON.EVENTS_OFF };
  if (!copy) return { haltedSince: null, reason: HIP3_REASON.EVENTS_NO_COPY };
  if (copy.view.since === null) return { haltedSince: null, reason: HIP3_REASON.EVENTS_NOT_STARTED };
  const latest = copy.view.halts[dex.toLowerCase()];
  return latest?.kind === 'dex_halted' ? { haltedSince: latest.time, reason: null } : { haltedSince: null, reason: HIP3_REASON.HALTED_SINCE_NOT_SEEN };
}
