/**
 * The settlement tracker over its store, on the recorded readings and results: restart, lost state, gaps, the provider
 * down or half read, Hyperliquid without room, a result that is not there, an instant corrected, a full store, Redis
 * refusing. Redis, Hyperliquid and the provider are fakes; nothing connects anywhere.
 */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import {
  HIP4_SETTLED_DAYS_KEY,
  HIP4_SETTLED_HEAD_KEY,
  HIP4_SETTLED_PROVIDER_RETRY_MS,
  HIP4_SETTLED_RECONCILE_EVERY_MS,
  HIP4_SETTLED_ROWS_KEY_PREFIX,
  HIP4_SETTLED_ROWS_MAX,
  HIP4_SETTLED_SEED_PAGE,
  HIP4_SETTLED_SEED_PAGES_MAX,
  HIP4_SETTLED_TICK_MS,
  HIP4_SETTLED_TRACKER_KEY,
} from '../../../src/constants/hip4';
import type { Hip4SettledRow } from '../../../src/contracts/hip4/settled';
import { redisSettledIo, Hip4SettledStore } from '../../../src/services/hip4/hip4.settled-store';
import { resultOf } from '../../../src/services/hip4/hip4.settled-book';
import { providerResult, type Hip4ProviderRow } from '../../../src/services/hip4/hip4.settled-sources';
import { emptyHip4Tracker } from '../../../src/services/hip4/hip4.settled-tracker';
import { RECORDED_AT } from '../../fixtures/hip4/recorded';
import { FakeSettledIo, READINGS, RECORDED_OUTCOMES, RECORDED_RESULTS, trackerHarness, type TrackerHarness } from '../../fixtures/hip4/settled';

const HOUR = 3600_000;

/** Every row the store holds, by outcome. */
function stored(io: FakeSettledIo): Map<number, Hip4SettledRow> {
  const head = io.json(HIP4_SETTLED_HEAD_KEY);
  const rows = Object.keys(head.chunks).flatMap((day) => io.json<{ rows: Hip4SettledRow[] }>(HIP4_SETTLED_ROWS_KEY_PREFIX + day).rows);
  return new Map(rows.map((row) => [row.outcomeId, row]));
}

const dayTotal = (io: FakeSettledIo): number => Object.values(io.json<{ days: Record<string, number[]> }>(HIP4_SETTLED_DAYS_KEY).days).reduce((sum, day) => sum + day[0] + day[1] + day[2], 0);

/** The outcomes of the first reading that the second no longer lists and that have a recorded answer. */
function answeredDepartures(): number[] {
  const first = READINGS.first().digest!;
  const second = READINGS.second().digest!;
  return [...first.outcomeInfo].filter(([id, info]) => !info.fallback && !second.outcomeInfo.has(id) && RECORDED_OUTCOMES[id]).map(([id]) => id);
}

/** A tracker that has followed the first reading and seen the second, fifteen hours later. */
async function atSecond(harness: TrackerHarness = trackerHarness()): Promise<TrackerHarness> {
  await harness.run();
  await harness.read(READINGS.second());
  return harness;
}

describe('following the list', () => {
  it('reads one result every 30 s at most, the most traded first, and stores it with the figures of the market', async () => {
    const harness = await atSecond();
    expect(harness.settledOutcome).toHaveBeenCalledTimes(1);
    const firstRead = harness.settledOutcome.mock.calls[0][0];
    const traded = harness.io.json(HIP4_SETTLED_TRACKER_KEY).pending.map((entry: { traded: number | null }) => entry.traded ?? -1);
    const read = READINGS.first().digest!.outcomeInfo.get(firstRead)!.contracts24h!;
    expect(Math.max(...traded)).toBeLessThanOrEqual(read);

    harness.clock.now += 20_000;
    await harness.tracker.tick();
    expect(harness.settledOutcome).toHaveBeenCalledTimes(1);
    await harness.run(HOUR);
    const rows = stored(harness.io);
    const answered = answeredDepartures();
    expect(answered.length).toBeGreaterThan(10);
    expect(answered.every((id) => rows.get(id)?.settledAtSource === 'detected')).toBe(true);
    expect(rows.get(answered[0])?.before).not.toBeNull();
    expect(rows.size).toBe(answered.length);
    expect(dayTotal(harness.io)).toBe(answered.length);
  });

  it('asks Hyperliquid nothing while the shared budget has no room', async () => {
    const harness = trackerHarness();
    harness.room.has = false;
    await atSecond(harness);
    await harness.run(HOUR);
    expect(harness.settledOutcome).not.toHaveBeenCalled();
    harness.room.has = true;
    await harness.run(60_000);
    expect(harness.settledOutcome.mock.calls.length).toBeGreaterThan(0);
  });

  it('writes no result for an outcome Hyperliquid does not call settled, and counts it unread', async () => {
    const harness = trackerHarness();
    harness.settledOutcome.mockResolvedValue(null);
    await atSecond(harness);
    const gone = harness.io.json(HIP4_SETTLED_HEAD_KEY).pending;
    // Four answers each, at most two a minute.
    await harness.run((gone * 4 * 30 + 3 * 600) * 1000);
    const head = harness.io.json(HIP4_SETTLED_HEAD_KEY);
    expect([head.pending, head.unread]).toEqual([0, gone]);
    expect(stored(harness.io).size).toBe(0);
  });

  it('keeps what is pending through a failing Hyperliquid, and calls it unread after a day', async () => {
    const harness = trackerHarness();
    harness.settledOutcome.mockRejectedValue(new Error('429'));
    await atSecond(harness);
    const gone = harness.io.json(HIP4_SETTLED_HEAD_KEY).pending;
    await harness.run(20 * HOUR);
    expect(harness.io.json(HIP4_SETTLED_HEAD_KEY).pending).toBe(gone);
    await harness.run(5 * HOUR);
    expect(harness.io.json(HIP4_SETTLED_HEAD_KEY)).toMatchObject({ pending: 0, unread: gone });
  });
});

describe('a restart', () => {
  it('finds what left meanwhile, says the gap, and counts nothing twice', async () => {
    const before = trackerHarness();
    await before.run();
    before.reading.read = READINGS.second();
    before.clock.now = READINGS.second().copy!.readAt + 1_000;
    const after = before.restart();
    await after.run(HOUR);
    expect(after.settledOutcome.mock.calls.length).toBeGreaterThan(10);
    const head = after.io.json(HIP4_SETTLED_HEAD_KEY);
    expect(head.gaps).toEqual([{ from: RECORDED_AT, to: READINGS.second().copy!.readAt }]);
    expect(head.followedSince).toBe(RECORDED_AT);

    const rows = stored(after.io).size;
    const again = after.restart();
    await again.run(HOUR);
    expect([stored(again.io).size, dayTotal(again.io), again.io.json(HIP4_SETTLED_HEAD_KEY).gaps.length]).toEqual([rows, rows, 1]);
    expect(again.settledOutcome.mock.calls.filter(([id]) => stored(again.io).has(id))).toEqual([]);
  });

  it('records a gap, however short, when its state is lost and the store is not', async () => {
    const harness = await atSecond();
    await harness.run(HOUR);
    const { listedAt, gaps } = harness.io.json(HIP4_SETTLED_HEAD_KEY);
    const rows = stored(harness.io).size;
    harness.io.values.delete(HIP4_SETTLED_TRACKER_KEY);
    const after = harness.restart();
    after.clock.now += 60_000;
    await after.tracker.tick();
    const head = after.io.json(HIP4_SETTLED_HEAD_KEY);
    expect(head.gaps).toEqual([...gaps, { from: listedAt, to: after.clock.now }]);
    expect([stored(after.io).size, head.followedSince, head.seeded]).toEqual([rows, RECORDED_AT, true]);
  });

  it('writes nothing over a store it cannot read, and goes on when it can', async () => {
    const harness = await atSecond();
    const before = new Map(harness.io.values);
    harness.io.down = true;
    await harness.run(HOUR);
    expect(harness.io.values).toEqual(before);
    harness.io.down = false;
    await harness.run(HOUR);
    expect(stored(harness.io).size).toBe(answeredDepartures().length);
  });

  it('reads the store again after a write that failed, and loses no departure', async () => {
    const harness = trackerHarness();
    await harness.run();
    harness.io.failWrite = true;
    await harness.read(READINGS.second());
    expect(harness.io.json(HIP4_SETTLED_HEAD_KEY).pending).toBe(0);
    harness.io.failWrite = false;
    await harness.run(HOUR);
    expect(stored(harness.io).size).toBe(answeredDepartures().length);
    expect(dayTotal(harness.io)).toBe(answeredDepartures().length);
  });

  it('writes rows of one day under their own key, beside the head, the counts and its state', async () => {
    const harness = await atSecond();
    await harness.run(HOUR);
    expect([...harness.io.values.keys()].sort()).toEqual([HIP4_SETTLED_DAYS_KEY, HIP4_SETTLED_HEAD_KEY, `${HIP4_SETTLED_ROWS_KEY_PREFIX}2026-12-08`, HIP4_SETTLED_TRACKER_KEY].sort());
  });
});

describe("the provider's history and its hourly read", () => {
  const history = (): unknown[] => RECORDED_RESULTS;

  it('reads the pages until an empty one, then the names, and counts each result once', async () => {
    const harness = trackerHarness();
    harness.provider.rows = history();
    await harness.run(HOUR);
    expect(harness.settlements.mock.calls.slice(0, 6).map(([page]) => page.offset)).toEqual([0, 200, 400, 600, 800, RECORDED_RESULTS.length]);
    expect(harness.settlements.mock.calls.slice(0, 6).every(([page]) => page.limit === HIP4_SETTLED_SEED_PAGE)).toBe(true);
    expect(harness.markets).toHaveBeenCalledWith({ status: 'settled', limit: HIP4_SETTLED_SEED_PAGE, offset: 0 });
    expect([stored(harness.io).size, dayTotal(harness.io), harness.io.json(HIP4_SETTLED_HEAD_KEY).seeded]).toEqual([896, 896, true]);
  });

  it('resumes a history interrupted half way, from where it stopped', async () => {
    const harness = trackerHarness();
    harness.provider.rows = history();
    await harness.tracker.tick();
    expect(harness.io.json(HIP4_SETTLED_HEAD_KEY).seeded).toBe(false);
    harness.provider.down = true;
    harness.clock.now += 10_000;
    await harness.tracker.tick();
    const calls = harness.settlements.mock.calls.length;
    harness.clock.now += HIP4_SETTLED_PROVIDER_RETRY_MS - 1_000;
    await harness.tracker.tick();
    expect(harness.settlements).toHaveBeenCalledTimes(calls);

    const after = harness.restart();
    after.provider.down = false;
    after.clock.now += 1_000;
    await after.run(HOUR / 2);
    expect(after.settlements.mock.calls[0][0]).toEqual({ limit: HIP4_SETTLED_SEED_PAGE, offset: 200 });
    expect([stored(after.io).size, dayTotal(after.io)]).toEqual([896, 896]);
  });

  it.each([
    ['its state kept', false],
    ['its state lost', true],
  ])('reads the whole list again after a stop of days (%s), not after a short one', async (_name, lost) => {
    const harness = trackerHarness();
    harness.provider.rows = history();
    await harness.run(HOUR);
    const asked = async (hours: number): Promise<number[]> => {
      if (lost) harness.io.values.delete(HIP4_SETTLED_TRACKER_KEY);
      harness.clock.now += hours * HOUR;
      const after = harness.restart();
      const read = READINGS.first();
      after.reading.read = { ...read, copy: { ...read.copy!, readAt: after.clock.now - 1_000 } };
      await after.run(10 * 60_000);
      return after.settlements.mock.calls.filter(([page]) => page.limit === HIP4_SETTLED_SEED_PAGE).map(([page]) => page.offset);
    };
    expect(await asked(12)).toEqual([]);
    expect(await asked(72)).toEqual([0, 200, 400, 600, 800, RECORDED_RESULTS.length]);
    expect([stored(harness.io).size, dayTotal(harness.io)]).toEqual([896, 896]);
  });

  it('follows the list and reads Hyperliquid while the provider is down', async () => {
    const harness = trackerHarness();
    harness.provider.down = true;
    await atSecond(harness);
    await harness.run(HOUR);
    const head = harness.io.json(HIP4_SETTLED_HEAD_KEY);
    expect([head.seeded, head.providerAt]).toEqual([false, null]);
    expect(stored(harness.io).size).toBe(answeredDepartures().length);
  });

  /** A raw row of the provider for an outcome, three of which make one result. */
  const rawRows = (outcome: number, at: number) =>
    [2_000, 1_000, 0].map((before, n) => ({ outcome_id: outcome, settle_fraction: 1.0, details: 'price:5', block_time: new Date(at - before).toISOString().replace('Z', ''), block_height: 100 - n, nonce: 100 - n }));

  it('replaces a detected instant by the one of the provider, once, also from one day to another', async () => {
    const harness = await atSecond();
    await harness.run(HOUR);
    const [id] = answeredDepartures();
    const detected = stored(harness.io).get(id)!;
    const count = dayTotal(harness.io);
    // It really settled on the evening of the 7th: seen gone only on the 8th.
    const instant = Date.UTC(2026, 11, 7, 20, 0, 0);
    harness.provider.rows = rawRows(id, instant);
    await harness.run(HIP4_SETTLED_RECONCILE_EVERY_MS);
    await harness.run(HIP4_SETTLED_RECONCILE_EVERY_MS);
    const row = stored(harness.io).get(id)!;
    expect(row).toMatchObject({ settledAtSource: 'provider', settledAt: instant, uncertaintyMs: 0, title: detected.title, market: detected.market, before: detected.before });
    expect(dayTotal(harness.io)).toBe(count);
    const days = harness.io.json(HIP4_SETTLED_DAYS_KEY).days;
    expect(days['2026-12-07']).toEqual(resultOf(row.result.fraction).kind === 'yes' ? [1, 0, 0] : [0, 1, 0]);
    expect(harness.io.json(HIP4_SETTLED_HEAD_KEY).chunks['2026-12-07']).toBeDefined();
  });

  it('spares the read of Hyperliquid for a result the provider already gave', async () => {
    const harness = trackerHarness();
    const [id] = answeredDepartures();
    harness.provider.rows = rawRows(id, RECORDED_AT + HOUR);
    await harness.run(60_000);
    await harness.read(READINGS.second());
    await harness.run(HOUR);
    expect(harness.settledOutcome.mock.calls.map(([outcome]) => outcome)).not.toContain(id);
    expect(stored(harness.io).get(id)).toMatchObject({ settledAtSource: 'provider', title: expect.any(String) });
    expect(stored(harness.io).get(id)!.before).not.toBeNull();
  });

  it("looks up by its number a market of the hourly read that nothing names, and never takes a question's fallback for a result", async () => {
    const harness = trackerHarness();
    await harness.run(60_000);
    const fallback = READINGS.first().copy!.questions.find((question) => question.fallback !== null)!.fallback!;
    harness.provider.rows = [...rawRows(5, RECORDED_AT), ...rawRows(fallback, RECORDED_AT), ...rawRows(6, RECORDED_AT)];
    harness.provider.markets = [
      { outcome_id: 5, question_id: null, name: 'Recurring', description: 'class:priceBinary|underlying:BTC|expiry:20261207-0600|targetPrice:43974|period:1d' },
      { outcome_id: 6, question_id: 4, name: 'Recurring Fallback', description: 'other' },
    ];
    await harness.run(HIP4_SETTLED_RECONCILE_EVERY_MS);
    const rows = stored(harness.io);
    expect([...rows.keys()]).toEqual([5]);
    expect(rows.get(5)).toMatchObject({ title: 'BTC above 43,974 on Dec 7 at 6:00 AM UTC?', closesAt: Date.UTC(2026, 11, 7, 6) });
    expect(dayTotal(harness.io)).toBe(1);
    expect(harness.markets).toHaveBeenCalledWith({ outcome_id: 5 });
  });

  it('keeps the newest 10,000 results and the counts of every one it was given', async () => {
    const io = new FakeSettledIo();
    const full = new Hip4SettledStore(io, () => RECORDED_AT);
    const older = (n: number): Hip4ProviderRow => ({ outcomeId: 1_000_000 + n, fraction: 0, price: 1, at: RECORDED_AT - (n + 1) * 60_000, height: 0, nonce: 0, title: null });
    await full.sync();
    for (let n = 0; n < HIP4_SETTLED_ROWS_MAX; n++) full.book.upsert(providerResult(older(n)));
    const tracker = emptyHip4Tracker();
    tracker.seed.phase = 'done';
    await full.save({ listedAt: null, followedSince: null, gaps: [], seeded: true, providerAt: null }, tracker);

    const harness = trackerHarness(io);
    harness.provider.rows = rawRows(7, RECORDED_AT);
    await harness.run(60_000);
    const rows = stored(io);
    expect([rows.size, rows.has(7), dayTotal(io)]).toEqual([HIP4_SETTLED_ROWS_MAX, true, HIP4_SETTLED_ROWS_MAX + 1]);
    // What left is at or before the floor: read again, it is not counted a second time.
    const gone = older(HIP4_SETTLED_ROWS_MAX - 1);
    expect([rows.has(gone.outcomeId), io.json(HIP4_SETTLED_HEAD_KEY).floor]).toEqual([false, gone.at]);
    harness.provider.rows = rawRows(gone.outcomeId, gone.at);
    await harness.run(HIP4_SETTLED_RECONCILE_EVERY_MS * 2);
    expect(dayTotal(io)).toBe(HIP4_SETTLED_ROWS_MAX + 1);
  });

  it('stops the history at its bound of pages for a list that never ends', async () => {
    const harness = trackerHarness();
    harness.provider.rows = Array.from({ length: (HIP4_SETTLED_SEED_PAGES_MAX + 3) * HIP4_SETTLED_SEED_PAGE }, (_unused, n) => ({ outcome_id: 1 + (n % 3000), settle_fraction: 0, details: 'price:1', block_time: new Date(RECORDED_AT - n * 1_000).toISOString().replace('Z', '') }));
    for (let n = 0; n <= HIP4_SETTLED_SEED_PAGES_MAX + 3; n++) {
      await harness.tracker.tick();
      harness.clock.now += 10_000;
    }
    expect(harness.settlements).toHaveBeenCalledTimes(HIP4_SETTLED_SEED_PAGES_MAX);
    expect(harness.io.json(HIP4_SETTLED_HEAD_KEY).seeded).toBe(true);
  });
});

describe('Hip4SettledStore', () => {
  it('reads again only the days another writer changed', async () => {
    const harness = await atSecond();
    await harness.run(HOUR);
    const reader = new Hip4SettledStore(harness.io);
    await reader.sync();
    const size = reader.book.size;
    const read = jest.spyOn(harness.io, 'read');
    await reader.sync();
    expect(read).toHaveBeenCalledTimes(1);
    expect(reader.book.size).toBe(size);
  });

  it('holds nothing for a head it cannot trust', async () => {
    const io = new FakeSettledIo();
    io.values.set(HIP4_SETTLED_HEAD_KEY, '{"revision":1}');
    await expect(new Hip4SettledStore(io).sync()).resolves.toBeNull();
    io.values.set(HIP4_SETTLED_TRACKER_KEY, 'not json');
    await expect(new Hip4SettledStore(io).readTracker()).resolves.toBeNull();
  });

  it('asks nothing of a Redis that is not reachable: it rejects', async () => {
    await expect(redisSettledIo.read(['key'])).rejects.toThrow();
    await expect(redisSettledIo.write([['key', 'value']], [], 1)).rejects.toThrow();
  });
});

describe('the switch and the lock', () => {
  it('follows nothing and starts no timer while switched off', async () => {
    const harness = trackerHarness(new FakeSettledIo(), { enabled: () => false });
    const timer = jest.spyOn(global, 'setInterval');
    harness.tracker.startPolling();
    await harness.tracker.tick();
    expect(timer).not.toHaveBeenCalled();
    expect(harness.io.values.size).toBe(0);
    timer.mockRestore();
  });

  it('writes nothing while another instance holds the lock', async () => {
    const harness = trackerHarness(new FakeSettledIo(), { exclusive: async () => false });
    await harness.run(HOUR);
    expect(harness.io.values.size).toBe(0);
    expect(harness.settlements).not.toHaveBeenCalled();
  });

  it('ticks on a timer once started, and no more once stopped', async () => {
    jest.useFakeTimers();
    const exclusive = jest.fn(async () => false);
    const harness = trackerHarness(new FakeSettledIo(), { exclusive });
    harness.tracker.startPolling();
    harness.tracker.startPolling();
    await jest.advanceTimersByTimeAsync(HIP4_SETTLED_TICK_MS * 2);
    expect(exclusive).toHaveBeenCalledTimes(3);
    harness.tracker.stopPolling();
    await jest.advanceTimersByTimeAsync(HIP4_SETTLED_TICK_MS * 2);
    expect(exclusive).toHaveBeenCalledTimes(3);
    jest.useRealTimers();
  });
});
