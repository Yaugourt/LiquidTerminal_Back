import { z } from 'zod';
import { MARKET_EVENTS_DELIST_CONFIRM_MS, MARKET_EVENT_VALUE_MAX_LENGTH } from '../../constants/perps.market';
import { MARKET_ID_MAX_LENGTH } from '../../constants/perps.market-hourly';
import type { MarketRow } from '../../contracts/perps/market-rows';
import type { MarketEventKind } from '../../contracts/perps/market';

/*
 * The journal of the changes a Perpetuals market went through, without any I/O: two readings of the market list in,
 * the changes between them out. The tracker (`perps.market-events.service.ts`) keeps the last state in Redis and
 * writes what this returns.
 *
 * What counts as a change:
 * - `listed`: a market the last state does not know (or knew and had seen leave) is in the tradable list;
 * - `delisted`: a market has been out of the tradable list, in snapshots that were whole, for the confirmation time
 *   (`MARKET_EVENTS_DELIST_CONFIRM_MS`). One tour of the provider that misses a market, or a DEX that pauses for a
 *   moment, is not a delisting: the market only has to come back before the time is up;
 * - `leverage`: the maximum leverage differs from the last known value;
 * - `isolated_only`: the market became (or stopped being) isolated-margin only;
 * - `cap_hit` and `cap_exit`: the market is now listed at its open interest cap, or no longer is.
 *
 * A figure the snapshot does not have (null: a reference copy is missing, a DEX's cap list was not read) is not a
 * change: the last known value stays and nothing is written. A reading with no earlier state (a first run) only
 * seeds the state; it writes no event, so a deploy never journals 365 "listed" rows.
 *
 * An event's time is the minute the change was seen in. That is what makes a replay harmless: the same change seen
 * again in the same minute is the same row, and the table's unique key refuses it.
 */

const MINUTE_MS = 60_000;

/** What the tracker remembers of one market between two readings. */
export const marketStateSchema = z.object({
  /** The last known maximum leverage; null when none was ever known. */
  maxLeverage: z.number().nullable(),
  onlyIsolated: z.boolean().nullable(),
  atCap: z.boolean().nullable(),
  /** The market left the tradable list and a `delisted` event says so: a return is a `listed` event. */
  delisted: z.boolean(),
  /** The time (epoch ms) of the first whole snapshot the market was missing from; set while it waits out its confirmation, and kept once it is delisted. */
  missingSinceMs: z.number().int().nullable(),
});
export type MarketState = z.infer<typeof marketStateSchema>;

/** The state of every market, by id, and when the journal began. */
export const trackerStateSchema = z.object({
  seededAt: z.number().int(),
  markets: z.record(z.string(), marketStateSchema),
});
export type TrackerState = z.infer<typeof trackerStateSchema>;

/** A change to write. `time` is the start of the minute the change was seen in. */
export interface NewMarketEvent {
  time: number;
  market: string;
  kind: MarketEventKind;
  from: string | null;
  to: string | null;
}

/** A market that has been gone this long and has not come back is forgotten (its state is dropped). Coming back later is then a new listing, which it is. */
export const MARKET_FORGET_AFTER_MS = 90 * 24 * 3_600_000;

export const minuteOf = (ms: number): number => Math.floor(ms / MINUTE_MS) * MINUTE_MS;

const text = (value: number | boolean | null): string | null => (value === null ? null : String(value));
/** The open interest in whole dollars, for a cap event; null when the snapshot has none. */
const dollars = (value: number | null): string | null => (value === null || !Number.isFinite(value) ? null : String(Math.round(value)));

/** The part of a state a row gives. Where the row has no figure the earlier state's value stays. */
function fresh(row: MarketRow, before: MarketState | null): MarketState {
  return {
    maxLeverage: row.maxLeverage ?? before?.maxLeverage ?? null,
    onlyIsolated: row.onlyIsolated ?? before?.onlyIsolated ?? null,
    atCap: row.atCap ?? before?.atCap ?? null,
    delisted: false,
    missingSinceMs: null,
  };
}

/** A market the journal can hold: its id fits the column. */
const storable = (row: MarketRow): boolean => row.id.length <= MARKET_ID_MAX_LENGTH;

/**
 * The state a first reading seeds: every tradable market as it is now, no event.
 * `now` is the reading's time.
 */
export function seedState(rows: readonly MarketRow[], now: number): TrackerState {
  const markets: Record<string, MarketState> = {};
  for (const row of rows) if (storable(row)) markets[row.id] = fresh(row, null);
  return { seededAt: now, markets };
}

/** What `diffMarkets` gives back: the changes, and the state to keep. */
export interface MarketDiff {
  events: NewMarketEvent[];
  state: TrackerState;
}

/**
 * The changes between the stored state and a reading of the tradable list at `now`, and the state after it.
 * The reading must come from a whole snapshot: a snapshot that lacks a source would make every market of that
 * source look delisted, which the caller prevents (`snapshotUnfitReason`).
 */
export function diffMarkets(before: TrackerState, rows: readonly MarketRow[], now: number): MarketDiff {
  const events: NewMarketEvent[] = [];
  const time = minuteOf(now);
  const markets: Record<string, MarketState> = {};
  const seen = new Set<string>();

  for (const row of rows) {
    if (!storable(row)) continue;
    seen.add(row.id);
    const was = before.markets[row.id] ?? null;
    const next = fresh(row, was);
    markets[row.id] = next;
    if (was === null || was.delisted) {
      events.push({ time, market: row.id, kind: 'listed', from: null, to: text(next.maxLeverage) });
      continue;
    }
    if (was.maxLeverage !== null && row.maxLeverage !== null && was.maxLeverage !== row.maxLeverage) {
      events.push({ time, market: row.id, kind: 'leverage', from: text(was.maxLeverage), to: text(row.maxLeverage) });
    }
    if (was.onlyIsolated !== null && row.onlyIsolated !== null && was.onlyIsolated !== row.onlyIsolated) {
      events.push({ time, market: row.id, kind: 'isolated_only', from: text(was.onlyIsolated), to: text(row.onlyIsolated) });
    }
    if (was.atCap !== null && row.atCap !== null && was.atCap !== row.atCap) {
      // A cap event says how much open interest the market had when it reached or left the cap.
      events.push({ time, market: row.id, kind: row.atCap ? 'cap_hit' : 'cap_exit', from: null, to: dollars(row.oiUsd) });
    }
  }

  for (const [id, was] of Object.entries(before.markets)) {
    if (seen.has(id)) continue;
    if (was.delisted) {
      // Gone and already journalled: kept only so that a return is a listing, forgotten after a long absence.
      if (now - (was.missingSinceMs ?? now) < MARKET_FORGET_AFTER_MS) markets[id] = was;
      continue;
    }
    const missingSinceMs = was.missingSinceMs ?? now;
    if (now - missingSinceMs >= MARKET_EVENTS_DELIST_CONFIRM_MS) {
      events.push({ time: minuteOf(missingSinceMs), market: id, kind: 'delisted', from: text(was.maxLeverage), to: null });
      markets[id] = { ...was, delisted: true, missingSinceMs };
    } else {
      markets[id] = { ...was, missingSinceMs };
    }
  }

  return { events, state: { seededAt: before.seededAt, markets } };
}

/**
 * Whether a reading shows nothing the state does not already hold: every market of the reading is known, not
 * delisted and has the same three values, and no market of the state is waiting out its confirmation. The tracker
 * asks it of its own memory before it takes a lock, so a quiet minute costs a comparison and nothing else.
 */
export function unchanged(state: TrackerState, rows: readonly MarketRow[]): boolean {
  let present = 0;
  for (const row of rows) {
    if (!storable(row)) continue;
    present++;
    const was = state.markets[row.id];
    if (!was || was.delisted || was.missingSinceMs !== null) return false;
    if (row.maxLeverage !== null && was.maxLeverage !== row.maxLeverage) return false;
    if (row.onlyIsolated !== null && was.onlyIsolated !== row.onlyIsolated) return false;
    if (row.atCap !== null && was.atCap !== row.atCap) return false;
  }
  // A market of the state that is not in the reading is a change in the making (a confirmation to wait out), unless it was already journalled as delisted.
  const live = Object.values(state.markets).filter((market) => !market.delisted).length;
  return live === present;
}

/** An event as the journal's value columns take it: too long a value would fail the whole batch, so it is cut. */
export function fitValue(value: string | null): string | null {
  return value === null ? null : value.slice(0, MARKET_EVENT_VALUE_MAX_LENGTH);
}
