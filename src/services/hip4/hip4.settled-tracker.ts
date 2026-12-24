import {
  HIP4_SETTLED_CONFIRM_READINGS,
  HIP4_SETTLED_DAYS_KEPT,
  HIP4_DAY_MS,
  HIP4_SETTLED_DROP_MIN,
  HIP4_SETTLED_DROP_SHARE,
  HIP4_SETTLED_FALLBACKS_MAX,
  HIP4_SETTLED_GAP_AFTER_MS,
  HIP4_SETTLED_NULL_RETRIES,
  HIP4_SETTLED_QUEUE_MAX,
  HIP4_SETTLED_RETRY_MS,
  HIP4_SETTLED_UNREAD_AFTER_MS,
  HIP4_SETTLED_UNREAD_MAX,
} from '../../constants/hip4';
import type { Hip4Gap } from '../../contracts/hip4/fills';
import type { Hip4MarketsCopy } from '../../contracts/hip4/markets';
import type { Hip4SettledRow } from '../../contracts/hip4/settled';
import type { Hip4Pending, Hip4SettledTracker, Hip4Tracked } from '../../contracts/hip4/settled-store';
import type { Hip4Digest } from './hip4.digest';
import { resultOf } from './hip4.settled-book';
import type { Hip4ResultIdentity, Hip4Settlement } from './hip4.settled-sources';

/*
 * What left the market list. Each reading of the list is compared with what the last one held: an outcome gone is a
 * departure, kept with everything known of it until its result is read. A departure is not a result: only the answer of
 * Hyperliquid (or the data provider's list) makes one, so a market removed without one ends as `unread`. Pure: the state
 * given is changed, no I/O, no clock but the times given.
 */

export const emptyHip4Tracker = (): Hip4SettledTracker => ({
  listedAt: null,
  known: [],
  pending: [],
  unread: [],
  fallbacks: [],
  lastReadAt: null,
  seed: { phase: 'results', offset: 0, pages: 0 },
  reconciledAt: null,
  providerRetryAt: 0,
});

/** One reading of the market list, as the tracker compares it. */
export interface Hip4Listing {
  readAt: number;
  /** Rows of the list that could not be read: the reading may lack outcomes that are still there. */
  unreadRows: number;
  outcomes: ReadonlyMap<number, Hip4Tracked>;
  fallbacks: readonly number[];
  /** Named outcomes their question says are settled: gone as results, whether or not the list still holds them. */
  settledNamed: readonly number[];
}

/** The reading of the digest of one copy. The unnamed fallback of a question is never an outcome to follow. */
export function listingOf(copy: Hip4MarketsCopy, digest: Hip4Digest): Hip4Listing {
  const settledNamed = copy.questions.flatMap((question) => question.settledNamed);
  const settled = new Set(settledNamed);
  const fallbacks = copy.questions.map((question) => question.fallback).filter((id): id is number => id !== null);
  const markets = new Map(digest.markets.map((market) => [`${market.kind}:${market.id}`, market]));
  const outcomes = new Map<number, Hip4Tracked>();
  for (const [outcomeId, info] of digest.outcomeInfo) {
    const market = markets.get(`${info.kind}:${info.marketId}`);
    if (info.fallback || settled.has(outcomeId) || !market) continue;
    outcomes.set(outcomeId, {
      outcomeId,
      market: { kind: info.kind, id: info.marketId },
      title: market.title,
      outcomeName: info.name,
      category: market.category,
      deployer: market.deployer,
      closesAt: market.closesAt,
      closesKey: market.closesKey,
      listedAt: copy.readAt,
      traded: info.contracts24h,
      before: { contracts24h: market.contracts24h, collateralUsdc: market.collateralUsdc },
      missing: null,
    });
  }
  return { readAt: copy.readAt, unreadRows: copy.unreadRows, outcomes, fallbacks, settledNamed };
}

/** A reading still listing an outcome: its own words, and the last figures known where it has none. A partial reading changes nothing but the time. */
function seenAgain(held: Hip4Tracked, seen: Hip4Tracked, partial: boolean): Hip4Tracked {
  if (partial) return { ...held, listedAt: seen.listedAt, missing: null };
  return {
    ...seen,
    traded: seen.traded ?? held.traded,
    before: { contracts24h: seen.before.contracts24h ?? held.before.contracts24h, collateralUsdc: seen.before.collateralUsdc ?? held.before.collateralUsdc },
  };
}

export interface Hip4Followed {
  departed: Hip4Pending[];
  /** Time the back did not follow, when the last reading it compared is too far back. */
  gap: Hip4Gap | null;
}

/**
 * Compares a reading with the state and updates it: what is gone joins `pending`. A reading with unread rows, or that
 * lost many outcomes at once, may be partial: what it lacks leaves only after several readings without it. A reading
 * not newer than the last one changes nothing.
 */
export function followListing(state: Hip4SettledTracker, listing: Hip4Listing): Hip4Followed {
  const last = state.listedAt;
  if (last !== null && listing.readAt <= last) return { departed: [], gap: null };
  const gap = last !== null && listing.readAt - last > HIP4_SETTLED_GAP_AFTER_MS ? { from: last, to: listing.readAt } : null;
  const fallbacks = new Set([...state.fallbacks, ...listing.fallbacks]);
  const settledNamed = new Set(listing.settledNamed);
  // What turns out to be the fallback of a question was never a result to wait for.
  const known = new Map(state.known.filter((entry) => !fallbacks.has(entry.outcomeId)).map((entry) => [entry.outcomeId, entry]));
  const absent = [...known.keys()].filter((id) => !listing.outcomes.has(id) && !settledNamed.has(id)).length;
  const partial = listing.unreadRows > 0 || (absent > HIP4_SETTLED_DROP_MIN && absent > known.size * HIP4_SETTLED_DROP_SHARE);

  const next: Hip4Tracked[] = [];
  const departed: Hip4Pending[] = [];
  for (const [id, entry] of known) {
    const seen = listing.outcomes.get(id);
    if (seen) {
      next.push(seenAgain(entry, seen, partial));
      continue;
    }
    const missing = { since: entry.missing?.since ?? listing.readAt, readings: (entry.missing?.readings ?? 0) + 1 };
    if (settledNamed.has(id) || !partial || missing.readings >= HIP4_SETTLED_CONFIRM_READINGS) {
      const { missing: _missing, ...gone } = entry;
      departed.push({ ...gone, goneAt: missing.since, tries: 0, notSettled: 0, nextTryAt: listing.readAt });
    } else next.push({ ...entry, missing });
  }
  for (const [id, seen] of listing.outcomes) if (!known.has(id)) next.push(seen);

  // Listed again: it had not left.
  state.pending = [...state.pending.filter((entry) => !listing.outcomes.has(entry.outcomeId) && !fallbacks.has(entry.outcomeId)), ...departed];
  state.unread = state.unread.filter((entry) => !listing.outcomes.has(entry.id));
  state.known = next;
  state.fallbacks = [...fallbacks].slice(-HIP4_SETTLED_FALLBACKS_MAX);
  state.listedAt = listing.readAt;
  return { departed, gap };
}

/** The most traded first, then the most collateral, then the first gone: who matters most. */
export function byTraded(a: Hip4Pending, b: Hip4Pending): number {
  return (b.traded ?? -1) - (a.traded ?? -1) || (b.before.collateralUsdc ?? -1) - (a.before.collateralUsdc ?? -1) || a.goneAt - b.goneAt || a.outcomeId - b.outcomeId;
}

/** Gives up on a pending outcome: it is `unread`, in no count of results. */
export function giveUp(state: Hip4SettledTracker, outcomeIds: ReadonlySet<number>): void {
  const gone = state.pending.filter((entry) => outcomeIds.has(entry.outcomeId));
  if (gone.length === 0) return;
  state.pending = state.pending.filter((entry) => !outcomeIds.has(entry.outcomeId));
  state.unread = [...state.unread, ...gone.map((entry) => ({ id: entry.outcomeId, at: entry.goneAt }))].sort((a, b) => a.at - b.at || a.id - b.id).slice(-HIP4_SETTLED_UNREAD_MAX);
}

/** Outcomes gone for a day without a result, and those past the room of the queue (the least traded), become `unread`. */
export function expirePending(state: Hip4SettledTracker, now: number): void {
  giveUp(state, new Set(state.pending.filter((entry) => now - entry.goneAt >= HIP4_SETTLED_UNREAD_AFTER_MS).map((entry) => entry.outcomeId)));
  if (state.pending.length > HIP4_SETTLED_QUEUE_MAX) giveUp(state, new Set([...state.pending].sort(byTraded).slice(HIP4_SETTLED_QUEUE_MAX).map((entry) => entry.outcomeId)));
  state.unread = state.unread.filter((entry) => now - entry.at < HIP4_SETTLED_DAYS_KEPT * HIP4_DAY_MS);
}

/**
 * The next outcome whose result is due to be read, or null: the ones asked the fewest times first, the most traded among
 * them. Without that, a few outcomes that never answer would come back ten minutes later ahead of all the others, and at
 * two reads a minute the others would never be asked.
 */
export function nextToRead(state: Hip4SettledTracker, now: number): Hip4Pending | null {
  return state.pending.filter((entry) => entry.nextTryAt <= now).sort((a, b) => a.tries - b.tries || byTraded(a, b))[0] ?? null;
}

/** Hyperliquid said the outcome is not settled: asked again later, a few times, then `unread`. */
export function notSettled(state: Hip4SettledTracker, pending: Hip4Pending, now: number): void {
  pending.notSettled += 1;
  pending.nextTryAt = now + HIP4_SETTLED_RETRY_MS;
  if (pending.notSettled > HIP4_SETTLED_NULL_RETRIES) giveUp(state, new Set([pending.outcomeId]));
}

/** The read failed: tried again later, until the outcome is a day old. */
export function readFailed(pending: Hip4Pending, now: number): void {
  pending.nextTryAt = now + HIP4_SETTLED_RETRY_MS;
}

/** What the tracker knows of an outcome, as a result names it. */
export function identityOf(entry: Hip4Tracked | Hip4Pending): Hip4ResultIdentity & { before: NonNullable<Hip4SettledRow['before']> } {
  return {
    market: entry.market,
    title: entry.title,
    outcomeName: entry.outcomeName,
    category: entry.category,
    deployer: entry.deployer,
    closesAt: entry.closesAt,
    closesKey: entry.closesKey,
    before: { at: entry.listedAt, ...entry.before },
  };
}

/**
 * A result Hyperliquid gave for an outcome gone from the list. It has no instant: the row carries the first reading
 * without the outcome, true to the time since the last reading that listed it.
 */
export function detectedResult(pending: Hip4Pending, settlement: Hip4Settlement): Hip4SettledRow {
  return {
    outcomeId: pending.outcomeId,
    ...identityOf(pending),
    result: resultOf(settlement.fraction),
    detail: settlement.price === null ? 'none' : 'price',
    settlementPrice: settlement.price,
    settledAt: pending.goneAt,
    settledAtSource: 'detected',
    uncertaintyMs: Math.max(0, pending.goneAt - pending.listedAt),
    delayMs: null,
  };
}
