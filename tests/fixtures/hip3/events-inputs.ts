import { HIP3_EVENTS_VIEW_KEY } from '../../../src/constants/hip3.events';
import { hip3EventsViewSchema, type Hip3EventRow, type Hip3EventsView } from '../../../src/contracts/hip3/events';
import { RECORDED_AT } from './overview-inputs';

const MINUTE = 60_000;

/**
 * SYNTHETIC rows for the tests (and the recorded answers): the table holds no real event yet, so these are written by
 * hand with the shape the tracker writes. The halt of `hyna` is dated 3 hours before the recorded reading; `cash` has
 * no event at all (it was halted when the journal began).
 */
export const SYNTHETIC_EVENT_ROWS: Hip3EventRow[] = [
  { time: RECORDED_AT - 20 * MINUTE, confirmedAt: RECORDED_AT - 10 * MINUTE, scope: 'dex', dex: 'xyz', market: null, kind: 'cap_changed', from: '5000000000', to: '6000000000', source: 'limits' },
  { time: RECORDED_AT - 45 * MINUTE, confirmedAt: null, scope: 'market', dex: 'xyz', market: 'xyz:SOXL', kind: 'leverage', from: '10', to: '5', source: 'market_journal' },
  { time: RECORDED_AT - 90 * MINUTE, confirmedAt: RECORDED_AT - 80 * MINUTE, scope: 'dex', dex: 'km', kind: 'fee_scale', market: null, from: '1', to: '0.5-1', source: 'metas' },
  { time: RECORDED_AT - 3 * 3_600_000, confirmedAt: RECORDED_AT - 3 * 3_600_000 + 10 * MINUTE, scope: 'dex', dex: 'hyna', market: null, kind: 'dex_halted', from: 'active', to: 'halted', source: 'digest' },
];

/** The view as the tracker's journal would give it. */
export const syntheticEventsView = (over: Partial<Hip3EventsView> = {}, now: number = RECORDED_AT - MINUTE): Hip3EventsView =>
  hip3EventsViewSchema.parse({
    rows: SYNTHETIC_EVENT_ROWS,
    halts: { hyna: { kind: 'dex_halted', time: RECORDED_AT - 3 * 3_600_000, confirmedAt: RECORDED_AT - 3 * 3_600_000 + 10 * MINUTE } },
    since: now - 2 * 86_400_000,
    lookedAt: now,
    ...over,
  });

/** The key and the value the scheduler keeps for a view computed at `at`, for a fake Redis. */
export const storedEventsView = (view: Hip3EventsView, at: number = RECORDED_AT - MINUTE): [string, string] => [`${HIP3_EVENTS_VIEW_KEY}:swr`, JSON.stringify({ at, value: view })];
