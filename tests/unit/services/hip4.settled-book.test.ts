/** The results held: one per outcome whatever says it, counted once, moved to another day when its instant is. */
import { HIP4_DAY_MS } from '../../../src/constants/hip4';
import type { Hip4SettledRow } from '../../../src/contracts/hip4/settled';
import { Hip4SettledBook, mergeResults } from '../../../src/services/hip4/hip4.settled-book';
import { Hip4SettledStore } from '../../../src/services/hip4/hip4.settled-store';
import { emptyHip4Tracker } from '../../../src/services/hip4/hip4.settled-tracker';
import { FakeSettledIo } from '../../fixtures/hip4/settled';

const DAY = Date.UTC(2026, 11, 7);

function detected(outcomeId: number, over: Partial<Hip4SettledRow> = {}): Hip4SettledRow {
  return {
    outcomeId,
    market: { kind: 'question', id: 3 },
    title: 'A question',
    outcomeName: 'A name',
    category: 'recurring',
    deployer: 'protocol',
    result: { kind: 'yes', fraction: 1 },
    detail: 'none',
    settlementPrice: null,
    closesAt: DAY + 6 * 3600_000,
    closesKey: 'expiry',
    settledAt: DAY + 6 * 3600_000 + 60_000,
    settledAtSource: 'detected',
    uncertaintyMs: 45_000,
    delayMs: null,
    before: { at: DAY + 6 * 3600_000, contracts24h: 10, collateralUsdc: 5 },
    ...over,
  };
}

const provider = (outcomeId: number, at: number, over: Partial<Hip4SettledRow> = {}): Hip4SettledRow =>
  detected(outcomeId, { market: { kind: 'outcome', id: outcomeId }, title: null, outcomeName: null, settledAt: at, settledAtSource: 'provider', uncertaintyMs: 0, detail: 'price', settlementPrice: 12.5, before: null, ...over });

const counts = (book: Hip4SettledBook) => Object.fromEntries(book.dayCounts());

describe('Hip4SettledBook', () => {
  it('counts the same result once, however often it is given', () => {
    const book = new Hip4SettledBook();
    expect(book.upsert(detected(1))).toBe(true);
    expect(book.upsert(detected(1))).toBe(false);
    expect([book.size, counts(book)]).toEqual([1, { '2026-12-07': [1, 0, 0] }]);
  });

  it('takes the instant of the provider over the time the market was seen gone, and keeps the names of the market seen listed', () => {
    const book = new Hip4SettledBook();
    book.upsert(detected(1));
    book.upsert(provider(1, DAY + 6 * 3600_000 + 12_000));
    expect(book.get(1)).toMatchObject({ title: 'A question', outcomeName: 'A name', market: { kind: 'question', id: 3 }, settledAtSource: 'provider', settledAt: DAY + 6 * 3600_000 + 12_000, uncertaintyMs: 0, delayMs: 12_000, detail: 'price', settlementPrice: 12.5 });
    expect(book.get(1)?.before).not.toBeNull();
  });

  it('moves the count with an instant corrected from one day to another, and says so for both days', () => {
    const book = new Hip4SettledBook();
    book.upsert(detected(1, { closesAt: null, settledAt: DAY + HIP4_DAY_MS + 30_000 }));
    book.takeChanges();
    book.upsert(provider(1, DAY + HIP4_DAY_MS - 5_000, { closesAt: null }));
    expect(counts(book)).toEqual({ '2026-12-07': [1, 0, 0] });
    expect(book.takeChanges()).toEqual({ days: ['2026-12-08', '2026-12-07'], counts: true });
  });

  it('keeps the latest of two instants of the provider, in either order', () => {
    const [early, late] = [provider(1, DAY + 1_000), provider(1, DAY + 2_000)];
    expect(mergeResults(early, late).settledAt).toBe(DAY + 2_000);
    expect(mergeResults(late, early).settledAt).toBe(DAY + 2_000);
  });

  it("counts a result by what Hyperliquid's own reading says when the two differ", () => {
    const book = new Hip4SettledBook();
    book.upsert(provider(1, DAY + 1_000));
    book.upsert(detected(1, { result: { kind: 'no', fraction: 0 } }));
    expect([book.get(1)?.result.kind, counts(book)]).toEqual(['no', { '2026-12-07': [0, 1, 0] }]);
  });

  it('keeps the newest rows and their counts, and never adds again what left', () => {
    const book = new Hip4SettledBook();
    for (let id = 1; id <= 5; id++) book.upsert(detected(id, { settledAt: DAY + id * HIP4_DAY_MS }));
    book.trim(3);
    expect(book.all().map((row) => row.outcomeId).sort()).toEqual([3, 4, 5]);
    expect(book.floor).toBe(DAY + 2 * HIP4_DAY_MS);
    expect(book.upsert(provider(2, DAY + 2 * HIP4_DAY_MS))).toBe(false);
    expect([...book.dayCounts().values()].reduce((sum, [yes]) => sum + yes, 0)).toBe(5);
  });

  it('keeps 400 days of counts', () => {
    const book = new Hip4SettledBook();
    book.upsert(detected(1, { settledAt: DAY }));
    book.upsert(detected(2, { settledAt: DAY + 399 * HIP4_DAY_MS }));
    expect(book.dayCounts().size).toBe(2);
    book.upsert(detected(3, { settledAt: DAY + 400 * HIP4_DAY_MS }));
    expect([...book.dayCounts().keys()]).not.toContain('2026-12-07');
    expect(book.upsert(detected(4, { settledAt: DAY - HIP4_DAY_MS }))).toBe(true);
    expect(book.dayCounts().size).toBe(2);
  });

  it('names a result no market seen listed describes, and leaves the others alone', () => {
    const book = new Hip4SettledBook();
    book.upsert(provider(1, DAY + 7 * 3600_000, { closesAt: null, closesKey: null }));
    book.upsert(detected(2));
    const identity = { market: { kind: 'outcome' as const, id: 1 }, title: 'Named', outcomeName: null, category: 'recurring' as const, deployer: 'protocol', closesAt: DAY + 6 * 3600_000, closesKey: 'expiry' as const };
    book.describe(1, identity);
    book.describe(2, identity);
    expect(book.get(1)).toMatchObject({ title: 'Named', closesAt: DAY + 6 * 3600_000, delayMs: 3600_000 });
    expect(book.get(2)?.title).toBe('A question');
  });

  it('takes a row back with its count', () => {
    const book = new Hip4SettledBook();
    book.upsert(detected(1));
    book.remove(1);
    book.remove(99);
    expect([book.size, book.dayCounts().size]).toEqual([0, 0]);
  });
});

describe('two copies of the store, a tracker that writes and a route that reads', () => {
  const state = { listedAt: DAY, followedSince: DAY, gaps: [], seeded: true, providerAt: DAY };
  const ids = (store: Hip4SettledStore) => store.book.all().map((row) => row.outcomeId).sort((a, b) => a - b);

  it.each([
    ['the day before', DAY + HIP4_DAY_MS + 60_000, DAY + HIP4_DAY_MS - 30_000],
    ['the day after', DAY + HIP4_DAY_MS - 30_000, DAY + HIP4_DAY_MS + 60_000],
  ])('keeps a result whose instant is corrected to %s, both days having other rows', async (_, seenAt, exactAt) => {
    const io = new FakeSettledIo();
    const [tracker, route] = [new Hip4SettledStore(io), new Hip4SettledStore(io)];
    await tracker.sync();
    // The day the result moves to is stored first, so the route loads it before the day the result leaves.
    tracker.book.upsert(detected(2, { closesAt: null, settledAt: exactAt }));
    tracker.book.upsert(detected(3, { closesAt: null, settledAt: seenAt }));
    tracker.book.upsert(detected(1, { closesAt: null, settledAt: seenAt }));
    await tracker.save(state, emptyHip4Tracker());
    await route.sync();
    expect(ids(route)).toEqual([1, 2, 3]);

    tracker.book.upsert(provider(1, exactAt, { closesAt: null }));
    await tracker.save(state, emptyHip4Tracker());
    await route.sync();
    expect(ids(route)).toEqual([1, 2, 3]);
    expect(route.book.get(1)?.settledAt).toBe(exactAt);
    for (const day of ['2026-12-07', '2026-12-08']) expect(route.book.rowsOfDay(day)).toEqual(tracker.book.rowsOfDay(day));
    expect(counts(route.book)).toEqual(counts(tracker.book));
  });
});
