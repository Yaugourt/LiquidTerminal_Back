/** When a record of the history or a HIP-4 result may read Hyperliquid: with the Spot order books, 40 of weight at most in any minute. */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { HISTORY_MINUTE_MAX_WEIGHT } from '../../../src/constants/hourly-records';
import { FLOWS_HOURS, HOUR_MS, LEDGER_PAGE_ROWS } from '../../../src/constants/stable';
import type { SpotBooksCopy } from '../../../src/contracts/spot/copies';
import { booksAround, HistoryMinute, type HistoryMinuteDeps } from '../../../src/services/hourly/history.minute';
import { StablecoinsService, type StableServiceDeps } from '../../../src/services/stable/stable.service';

const S = 1_000;
const MINUTE = 60 * S;
const T = Date.parse('2026-12-29T12:00:00Z');

/** Books tried at these times, the others of the 30 two minutes ago: out of every minute around. */
const copyOf = (times: number[]): SpotBooksCopy => ({ books: Object.fromEntries([...times, ...Array<number>(30 - times.length).fill(T - 2 * MINUTE)].map((readAt, i) => [`@${i}`, { readAt, source: 'hyperliquid' as const, quoteUsd: 1, bids: [], asks: [] }])), failed: {} });

describe('booksAround', () => {
  it('counts the books read in the minute before and those due in the minute after, never more than one minute can hold', () => {
    expect(booksAround(copyOf([T - 2 * MINUTE, T - 3 * MINUTE]), T)).toBe(0);
    expect(booksAround(copyOf([T - 10 * S, T - 50 * S]), T)).toBe(2);
    // Due 40 s from now: with the read made 10 s ago in one minute, with the one made 50 s ago in none.
    expect(booksAround(copyOf([T - 10 * S, T - 50 * S, T - 5 * MINUTE + 40 * S]), T)).toBe(2);
    expect(booksAround(copyOf([T - 60 * MINUTE]), T)).toBe(1);
  });

  it('counts a pair without a book as due: the first fill leaves no place', () => {
    const { books } = copyOf([]);
    expect(booksAround({ books: { '@0': books['@0'] }, failed: {} }, T)).toBe(29);
    expect(booksAround({ books: {}, failed: {} }, T)).toBe(30);
  });

  it('counts a book that failed at its last try', () => {
    expect(booksAround({ ...copyOf([]), failed: { '@1': T - S } }, T)).toBe(1);
  });
});

const setup = (over: Partial<HistoryMinuteDeps> = {}) => {
  const clock = { now: T };
  const deps: HistoryMinuteDeps = { hasRoom: () => true, books: async () => copyOf([]), booksEnabled: () => true, now: () => clock.now, ...over };
  return { clock, minute: new HistoryMinute(deps) };
};
const recent = (n: number) => async () => copyOf(Array.from({ length: n }, (_, i) => T - i * S));

describe('HistoryMinute', () => {
  it('gives one read a minute', async () => {
    const { clock, minute } = setup();
    expect(await minute.take(20)).toBe(true);
    clock.now += 59 * S;
    expect(await minute.take(20)).toBe(false);
    clock.now += S;
    expect(await minute.take(20)).toBe(true);
  });

  it('gives none over the weight gate, nor beside more books than the minute has the place for', async () => {
    expect(await setup({ hasRoom: () => false }).minute.take(20)).toBe(false);
    expect(await setup({ books: recent(10) }).minute.take(20)).toBe(true);
    expect(await setup({ books: recent(11) }).minute.take(20)).toBe(false);
    expect(await setup({ books: recent(9) }).minute.take(22)).toBe(true);
    expect(await setup({ books: recent(10) }).minute.take(22)).toBe(false);
  });

  it('gives none when nothing says where the books are, and does not look when they are off', async () => {
    expect(await setup({ books: async () => null }).minute.take(20)).toBe(false);
    expect(await setup({ books: () => Promise.reject(new Error('Redis down')) }).minute.take(20)).toBe(false);
    expect(await setup({ books: () => Promise.reject(new Error('Redis down')), booksEnabled: () => false }).minute.take(20)).toBe(true);
  });

  it('gives the results two reads a minute with no book around, one beside ten, none beside more', async () => {
    const { clock, minute } = setup();
    expect([await minute.takeResult(), await minute.takeResult(), await minute.takeResult()]).toEqual([true, true, false]);
    clock.now += MINUTE;
    expect(await minute.takeResult()).toBe(true);
    const beside = setup({ books: recent(10) }).minute;
    expect([await beside.takeResult(), await beside.takeResult()]).toEqual([true, false]);
    expect(await setup({ books: recent(11) }).minute.takeResult()).toBe(false);
    expect(await setup({ hasRoom: () => false }).minute.takeResult()).toBe(false);
    expect(await setup({ books: () => Promise.reject(new Error('Redis down')) }).minute.takeResult()).toBe(false);
    expect(await setup({ books: async () => null, booksEnabled: () => false }).minute.takeResult()).toBe(true);
  });

  it('makes the results wait for a read of the history they are in the way of, 65 s at most', async () => {
    const { clock, minute } = setup({ booksEnabled: () => false });
    expect([await minute.takeResult(), await minute.takeResult()]).toEqual([true, true]);
    clock.now += 30 * S;
    expect(await minute.take(20)).toBe(false);
    clock.now += 30 * S;
    // The minute is free again, and the history has not come back yet.
    expect(await minute.takeResult()).toBe(false);
    expect(await minute.take(20)).toBe(true);
    expect(await minute.takeResult()).toBe(true);
    clock.now += MINUTE;
    expect([await minute.takeResult(), await minute.takeResult(), await minute.take(20)]).toEqual([true, true, false]);
    clock.now += 65 * S;
    // A history read that never came back does not hold them for good.
    expect(await minute.takeResult()).toBe(true);
  });

  it('over a day beside the books and a queue of results that never ends, never passes the paper figure and misses few auctions', async () => {
    // The books loop as it is written: a look every 15 s, a pair due 5 min after its last read, 4 s between two calls.
    const tried = Array.from({ length: 30 }, () => T - 10 * MINUTE);
    const { clock, minute } = setup({ books: async () => copyOf(tried) });
    const sent: { at: number; weight: number; result: boolean }[] = [];
    const auctions = new Set<number>();
    let queue: number[] = [];
    let lastCall = 0;
    let resultAt = 0;
    let nextAt = 0;
    for (; clock.now < T + 24 * HOUR_MS; clock.now += S) {
      const at = clock.now - T;
      if (at % (15 * S) === 0 && queue.length === 0) queue = tried.flatMap((time, i) => (clock.now - time >= 5 * MINUTE ? [i] : []));
      if (queue.length > 0 && clock.now - lastCall >= 4 * S) {
        tried[queue.shift()!] = lastCall = clock.now;
        sent.push({ at, weight: 2, result: false });
      }
      // The results: a look every 10 s, 30 s between two.
      if (at % (10 * S) === 0 && clock.now - resultAt >= 30 * S && (await minute.takeResult())) {
        resultAt = clock.now;
        sent.push({ at, weight: 20, result: true });
      }
      if (at % (5 * S) === 2 * S && at >= nextAt && (await minute.take(20))) {
        sent.push({ at, weight: 20, result: false });
        const auction = Math.floor(at / (3 * MINUTE));
        auctions.add(auction);
        nextAt = (auction + 1) * 3 * MINUTE + 10 * S;
      }
    }
    const busiest = Math.max(...sent.map(({ at }) => sent.filter((row) => row.at >= at && row.at < at + MINUTE).reduce((sum, { weight }) => sum + weight, 0)));
    const results = sent.filter(({ result }) => result).length;
    // 855 + 40 on paper: the results no longer come on top of the books.
    expect(busiest).toBeLessThanOrEqual(HISTORY_MINUTE_MAX_WEIGHT);
    expect(auctions.size).toBeGreaterThan(0.95 * 480);
    // About 200 outcomes leave the list a day.
    expect(results).toBeGreaterThan(600);
  });
});

describe('the flows, asked for by the hourly record', () => {
  const setup = () => {
    const held = new Map<string, string>();
    // A full page each time: the ledger never ends.
    const ledger = jest.fn(async (_user: string, startTime: number) => Array.from({ length: LEDGER_PAGE_ROWS }, (_, i) => ({ time: startTime + i + 1, hash: '0x', delta: { type: 'other' } })));
    const deps = {
      storage: { load: async (key: string) => held.get(key) ?? null, save: async (key: string, value: string) => void held.set(key, value) },
      now: () => T,
      enabled: () => true,
      upstream: { hyperliquid: { ledger }, hasRoom: () => true },
    } as unknown as StableServiceDeps;
    return { ledger, service: new StablecoinsService(deps) };
  };

  it('go on by one page, in a minute that has the place for it', async () => {
    const { ledger, service } = setup();
    expect(await service.flowHours(async () => false)).toBeNull();
    expect(ledger).not.toHaveBeenCalled();
    const free = setup();
    const copy = await free.service.flowHours(async () => true);
    expect(free.ledger).toHaveBeenCalledTimes(1);
    expect(copy!.data.readTo - (copy!.data.target - FLOWS_HOURS * HOUR_MS)).toBe(LEDGER_PAGE_ROWS);
  });
});
