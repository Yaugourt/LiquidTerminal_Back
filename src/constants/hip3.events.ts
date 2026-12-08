/**
 * Parameters of the HIP-3 events journal: the tracker that compares the copies of the section minute after minute and
 * writes what changed (`hip3_dex_event`), and the view `GET /hip3/events` reads. Keys carry a `v1` that is bumped when
 * the shape of what they hold changes, so a deploy never reads the old shape.
 */

const MINUTE_MS = 60_000;

/** The tracker looks at the copies this often (ms). A quiet look compares them with this process's memory and ends there: no lock, no Redis read, no query. */
export const HIP3_EVENTS_TICK_MS = MINUTE_MS;
/**
 * The last state of every watched fact, as the tracker stored it: what a change is measured from, shared by instances
 * and kept across restarts. No expiry: a state that silently expired after a quiet month would make the next reading
 * a first run, and the changes in between would be lost.
 */
export const HIP3_EVENTS_STATE_KEY = 'hip3:events:state:v1';
/** When the journal began (the moment the first state was stored, no expiry): a DEX with no event has had no change since then. */
export const HIP3_EVENTS_SINCE_KEY = 'hip3:events:since:v1';
/** The last moment the tracker read at least one copy it could trust (ms): a journal that has not looked for a while says so instead of looking quiet. */
export const HIP3_EVENTS_LOOK_KEY = 'hip3:events:look:v1';
export const HIP3_EVENTS_LOOK_TTL_S = 24 * 3_600;
/** One writer across instances. */
export const HIP3_EVENTS_LOCK = 'poll:hip3:events';
export const HIP3_EVENTS_LOCK_TTL_S = 60;
/**
 * A change is written once it has held this long (ms), in copies that were fit to be read at each look (the
 * market journal's own delay, `MARKET_EVENTS_DELIST_CONFIRM_MS`): a value seen on one reading and gone on the next is not
 * an event. The same delay for every kind, so that it is one number to say and to pin.
 */
export const HIP3_EVENTS_CONFIRM_MS = 10 * MINUTE_MS;

/** The view of the journal (`hip3:events:v1`): the newest events of both journals, computed by the scheduler, never by a request. */
export const HIP3_EVENTS_VIEW_KEY = 'hip3:events:v1';
/** Seconds between two computations of the view while it is watched (it is also refreshed at once after a write). */
export const HIP3_EVENTS_VIEW_ACTIVE_S = 60;
/** Rows the view holds, newest first. */
export const HIP3_EVENTS_VIEW_ROWS = 300;
/** The market events of the Perpetuals journal that the view adds are those of this many days back. */
export const HIP3_EVENTS_MARKET_DAYS = 90;
/** Rows one answer returns after the filters, newest first. */
export const HIP3_EVENTS_ANSWER_ROWS = 50;
/** The statements of the view end after this long (ms). */
export const HIP3_EVENTS_VIEW_TIMEOUT_MS = 5_000;
/** The view is `stale` once computed this long ago (ms): the database has not answered for five of its periods. */
export const HIP3_EVENTS_VIEW_STALE_AFTER_MS = 5 * MINUTE_MS;
/** The journal is said not to be looking once its last trusted look is older than this (ms): ten ticks. */
export const HIP3_EVENTS_LOOK_STALE_AFTER_MS = 10 * MINUTE_MS;

/** Widths of the columns of `hip3_dex_event`: a longer value would fail the whole batch, so it is cut. */
export const HIP3_EVENT_DEX_MAX_LENGTH = 32;
export const HIP3_EVENT_VALUE_MAX_LENGTH = 64;
export const HIP3_EVENT_SOURCE_MAX_LENGTH = 16;
