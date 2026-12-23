/**
 * What left the market list, on the recorded readings of 2026-12-07 08:56, 2026-12-08 00:10 and 14:56: real departures,
 * then the cases a recording does not hold (a partial list, a market removed without a result).
 */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { HIP4_SETTLED_CONFIRM_READINGS, HIP4_SETTLED_RETRY_MS, HIP4_SETTLED_UNREAD_AFTER_MS } from '../../../src/constants/hip4';
import type { Hip4SettledTracker } from '../../../src/contracts/hip4/settled-store';
import {
  detectedResult,
  emptyHip4Tracker,
  expirePending,
  followListing,
  listingOf,
  nextToRead,
  notSettled,
  readFailed,
  type Hip4Listing,
} from '../../../src/services/hip4/hip4.settled-tracker';
import { READINGS } from '../../fixtures/hip4/settled';

const listingAt = (read = READINGS.first()): Hip4Listing => listingOf(read.copy!, read.digest!);
const first = listingAt();

/** The first reading again, `ms` later, without the outcomes of `without`. */
const later = (ms: number, without: number[] = [], over: Partial<Hip4Listing> = {}): Hip4Listing => ({
  ...first,
  readAt: first.readAt + ms,
  outcomes: new Map([...first.outcomes].filter(([id]) => !without.includes(id)).map(([id, entry]) => [id, { ...entry, listedAt: first.readAt + ms }])),
  ...over,
});

const followed = (): Hip4SettledTracker => {
  const state = emptyHip4Tracker();
  followListing(state, first);
  return state;
};

describe('the recorded departures', () => {
  it('follows every outcome but the unnamed fallback of a question', () => {
    const read = READINGS.first();
    const fallbacks = read.copy!.questions.map((question) => question.fallback).filter((id) => id !== null);
    expect(fallbacks.length).toBeGreaterThan(0);
    expect(first.outcomes.size).toBe(read.copy!.outcomes.length - fallbacks.length);
    expect(fallbacks.some((id) => first.outcomes.has(id as number))).toBe(false);
  });

  it('gives no departure at the first reading, then every outcome gone with what was known of it', () => {
    const state = emptyHip4Tracker();
    expect(followListing(state, first)).toEqual({ departed: [], gap: null });
    const second = listingAt(READINGS.second());
    const { departed, gap } = followListing(state, second);
    const gone = [...first.outcomes.keys()].filter((id) => !second.outcomes.has(id));
    expect(gone.length).toBeGreaterThan(20);
    expect(departed.map((entry) => entry.outcomeId).sort((a, b) => a - b)).toEqual(gone.sort((a, b) => a - b));
    for (const entry of departed) {
      expect(entry).toMatchObject({ goneAt: second.readAt, listedAt: first.readAt, title: first.outcomes.get(entry.outcomeId)!.title, deployer: first.outcomes.get(entry.outcomeId)!.deployer });
    }
    // Fifteen hours between the two readings: what was born and settled in between was never seen.
    expect(gap).toEqual({ from: first.readAt, to: second.readAt });
    expect(state.pending).toHaveLength(gone.length);
  });

  it('goes on to the third reading, and forgets nothing still to be read', () => {
    const state = followed();
    followListing(state, listingAt(READINGS.second()));
    const before = state.pending.length;
    const { departed } = followListing(state, listingAt(READINGS.third()));
    expect(state.pending).toHaveLength(before + departed.length);
    expect(new Set(state.pending.map((entry) => entry.outcomeId)).size).toBe(state.pending.length);
  });

  it('changes nothing for a reading that is not newer', () => {
    const state = followed();
    const copy = JSON.stringify(state);
    expect(followListing(state, later(-1, [...first.outcomes.keys()].slice(0, 3)))).toEqual({ departed: [], gap: null });
    expect(JSON.stringify(state)).toBe(copy);
  });
});

describe('a list that may be partial', () => {
  const some = [...first.outcomes.keys()].slice(0, 5);
  const many = [...first.outcomes.keys()].slice(0, 200);

  it.each([
    ['rows it could not read', some, { unreadRows: 1 }],
    ['most of its outcomes gone at once', many, {}],
  ])('makes no departure from %s, until %s', (_name, without, over) => {
    const state = followed();
    for (let reading = 1; reading < HIP4_SETTLED_CONFIRM_READINGS; reading++) {
      expect(followListing(state, later(reading * 45_000, without, over)).departed).toEqual([]);
    }
    const { departed } = followListing(state, later(HIP4_SETTLED_CONFIRM_READINGS * 45_000, without, over));
    expect(departed).toHaveLength(without.length);
    // Gone since the first reading that lacked it, listed last before it.
    expect(departed[0]).toMatchObject({ goneAt: first.readAt + 45_000, listedAt: first.readAt });
  });

  it('forgets an absence when the outcome is back', () => {
    const state = followed();
    followListing(state, later(45_000, many));
    followListing(state, later(90_000));
    expect(state.known.every((entry) => entry.missing === null)).toBe(true);
    expect(state.pending).toEqual([]);
  });

  it('takes an outcome back from the queue and from the unread when it is listed again', () => {
    const state = followed();
    followListing(state, later(45_000, some));
    state.unread = [{ id: some[0], at: first.readAt }];
    followListing(state, later(90_000));
    expect([state.pending, state.unread]).toEqual([[], []]);
    expect(state.known).toHaveLength(first.outcomes.size);
  });
});

describe('a named outcome its question says is settled', () => {
  it('leaves at once, is queued once, and is not followed again while it is still listed', () => {
    const [id] = [...first.outcomes.values()].filter((entry) => entry.market.kind === 'question').map((entry) => entry.outcomeId);
    const state = followed();
    const settled = (ms: number) => later(ms, [id], { settledNamed: [id] });
    expect(followListing(state, settled(45_000)).departed.map((entry) => entry.outcomeId)).toEqual([id]);
    expect(followListing(state, settled(90_000)).departed).toEqual([]);
    expect(state.pending).toHaveLength(1);
  });
});

describe('reading the results', () => {
  const gone = (): Hip4SettledTracker => {
    const state = followed();
    followListing(state, later(45_000, [...first.outcomes.keys()].slice(0, 5)));
    return state;
  };

  it('takes the most traded first', () => {
    const state = gone();
    state.pending.forEach((entry, at) => (entry.traded = at === 2 ? 100 : at === 4 ? null : at));
    expect(nextToRead(state, first.readAt + 45_000)?.traded).toBe(100);
  });

  it('asks every outcome once before asking any of them again', () => {
    const state = gone();
    state.pending.forEach((entry, at) => (entry.traded = 10 - at));
    const [busiest] = state.pending;
    busiest.tries = 1;
    expect(nextToRead(state, first.readAt + 45_000)?.outcomeId).toBe(state.pending[1].outcomeId);
    state.pending.forEach((entry) => (entry.tries = 1));
    expect(nextToRead(state, first.readAt + 45_000)?.outcomeId).toBe(busiest.outcomeId);
  });

  it('asks a result that is not there a few times, ten minutes apart, then calls it unread, never a result', () => {
    const state = gone();
    const entry = state.pending[0];
    let now = first.readAt + 45_000;
    for (let answer = 1; answer <= 3; answer++) {
      notSettled(state, entry, now);
      expect(entry.nextTryAt).toBe(now + HIP4_SETTLED_RETRY_MS);
      now = entry.nextTryAt;
    }
    expect(state.unread).toEqual([]);
    notSettled(state, entry, now);
    expect(state.unread).toEqual([{ id: entry.outcomeId, at: entry.goneAt }]);
    expect(state.pending.map((one) => one.outcomeId)).not.toContain(entry.outcomeId);
  });

  it('tries a failed read again until the outcome has been gone a day', () => {
    const state = gone();
    const entry = state.pending[0];
    for (let n = 0; n < 20; n++) readFailed(entry, entry.goneAt + n * HIP4_SETTLED_RETRY_MS);
    expirePending(state, entry.goneAt + HIP4_SETTLED_UNREAD_AFTER_MS - 1);
    expect([state.pending.length, state.unread.length]).toEqual([5, 0]);
    expirePending(state, entry.goneAt + HIP4_SETTLED_UNREAD_AFTER_MS);
    expect([state.pending.length, state.unread.length]).toEqual([0, 5]);
  });

  it('writes a detected result at the time it was seen gone, true to the time since it was listed, without a delay', () => {
    const [entry] = gone().pending;
    expect(detectedResult(entry, { fraction: 0.5, price: null })).toMatchObject({
      outcomeId: entry.outcomeId,
      result: { kind: 'fraction', fraction: 0.5 },
      detail: 'none',
      settledAt: first.readAt + 45_000,
      settledAtSource: 'detected',
      uncertaintyMs: 45_000,
      delayMs: null,
      before: { at: first.readAt },
    });
  });
});
