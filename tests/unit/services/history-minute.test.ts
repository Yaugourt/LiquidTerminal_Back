/** When a record of the history or a HIP-4 result may read Hyperliquid: with the Spot order books, 40 of weight at most in any minute. */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { HISTORY_MINUTE_MAX_WEIGHT, PLACE_LOOK_MS } from '../../../src/constants/hourly-records';
import { HYPE_LAUNCH_LOOK_MS } from '../../../src/constants/hype';
import { copyKey, FLOWS_HOURS, HOUR_MS, LEDGER_PAGE_ROWS } from '../../../src/constants/stable';
import type { SpotBooksCopy } from '../../../src/contracts/spot/copies';
import type { HypeSupplyDayRow } from '../../../src/repositories/prisma/daily-records.repository';
import { DailyRecorder, type DailyRecorderDeps } from '../../../src/services/daily/daily.recorder';
import { booksAround, HistoryMinute, type HistoryMinuteDeps } from '../../../src/services/hourly/history.minute';
import { HourlyRecorder } from '../../../src/services/hourly/hourly.recorder';
import { HypeLaunchService, type HypeLaunchDeps } from '../../../src/services/hype/hype.launch.service';
import { readSupplyDay } from '../../../src/services/hype/hype.supply-day';
import { stableFlowHourlyRecord } from '../../../src/services/stable/stable.flow-hourly';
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
  const gate = { open: true };
  const deps: HistoryMinuteDeps = { hasRoom: () => gate.open, books: async () => copyOf([]), booksEnabled: () => true, now: () => clock.now, ...over };
  return { clock, gate, minute: new HistoryMinute(deps) };
};
const recent = (n: number) => async () => copyOf(Array.from({ length: n }, (_, i) => T - i * S));
/** The books that get a place, asked `times` times now. */
const books = (minute: HistoryMinute, times: number): number => Array.from({ length: times }, () => minute.takeBook()).filter(Boolean).length;

describe('HistoryMinute', () => {
  it('gives one read of the history a minute, none over the weight gate', async () => {
    const { clock, gate, minute } = setup();
    expect(await minute.take('gossip', 20)).toBe(true);
    clock.now += 59 * S;
    expect(await minute.take('gossip', 20)).toBe(false);
    clock.now += S;
    gate.open = false;
    expect(await minute.take('gossip', 20)).toBe(false);
    gate.open = true;
    expect(await minute.take('gossip', 20)).toBe(true);
  });

  it('gives the books 40 of weight in any 60 seconds, 20 beside a read of the history', async () => {
    const { clock, minute } = setup();
    expect(books(minute, 25)).toBe(20);
    clock.now += MINUTE;
    expect(await minute.take('launch', 20)).toBe(true);
    expect(books(minute, 25)).toBe(10);
  });

  it('makes the books leave its share to a read that waits, which goes at the first second the gate is open', async () => {
    const { clock, gate, minute } = setup();
    gate.open = false;
    expect(await minute.take('supply', 22)).toBe(false);
    // The gate opens between two looks and the books, far behind, go first: 9 of them, for the 22 that wait.
    gate.open = true;
    expect(books(minute, 30)).toBe(9);
    clock.now += 4 * S;
    expect(await minute.take('supply', 22)).toBe(true);
    expect(books(minute, 30)).toBe(0);
  });

  it('keeps the share of a second read that waits for the minute after the first', async () => {
    const { clock, minute } = setup();
    expect(await minute.take('launch', 20)).toBe(true);
    expect(await minute.take('supply', 22)).toBe(false);
    let made = 0;
    for (; clock.now < T + MINUTE; clock.now += S) {
      made += books(minute, 1);
      if ((clock.now - T) % (5 * S) === 0) expect(await minute.take('supply', 22)).toBe(false);
    }
    expect(made).toBe(9);
    expect(await minute.take('supply', 22)).toBe(true);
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

  it('gives the results a turn of their own after 5 minutes without a place, then waits again', async () => {
    // Books always due: a result never fits beside them.
    const { clock, minute } = setup({ books: async () => null });
    const given: number[] = [];
    for (; clock.now < T + 12 * MINUTE; clock.now += 10 * S) {
      if (await minute.takeResult()) given.push((clock.now - T) / MINUTE);
      books(minute, 2);
    }
    expect(given).toHaveLength(2);
    expect(given[0]).toBeGreaterThanOrEqual(5);
    expect(given[0]).toBeLessThan(6.5);
  });

  it('makes the results wait for a read of the history, 65 s after its last look at most', async () => {
    const { clock, minute } = setup({ booksEnabled: () => false });
    expect([await minute.takeResult(), await minute.takeResult()]).toEqual([true, true]);
    clock.now += 30 * S;
    expect(await minute.take('gossip', 20)).toBe(false);
    clock.now += 30 * S;
    // The minute is free again, and the history has not come back yet.
    expect(await minute.takeResult()).toBe(false);
    expect(await minute.take('gossip', 20)).toBe(true);
    expect(await minute.takeResult()).toBe(true);
    clock.now += MINUTE;
    expect([await minute.takeResult(), await minute.takeResult(), await minute.take('gossip', 20)]).toEqual([true, true, false]);
    clock.now += 65 * S;
    // A history read that never came back does not hold them for good.
    expect(await minute.takeResult()).toBe(true);
  });

  it('serves the readers that wait in their order, one a minute, the results last', async () => {
    const gate = { open: false };
    const { clock, minute } = setup({ booksEnabled: () => false, hasRoom: () => gate.open });
    // Asked in the opposite order, as their loops may.
    const ask = async (): Promise<string[]> => {
      const given: string[] = (await minute.takeResult()) ? ['results'] : [];
      for (const reader of ['gossip', 'flows', 'supply', 'launch'] as const) if (!served.includes(reader) && (await minute.take(reader, 20))) given.push(reader);
      return given;
    };
    const served: string[] = [];
    await ask();
    gate.open = true;
    for (let look = 0; look < 60; look++) {
      clock.now += 5 * S;
      served.push(...(await ask()));
    }
    expect(served.filter((reader) => reader !== 'results')).toEqual(['launch', 'supply', 'flows', 'gossip']);
    // While one of them waits no result goes; then the results have the rest of the minute.
    expect(served.indexOf('results')).toBe(4);
  });

  it('does not hold the others for a read that stopped asking', async () => {
    const gate = { open: false };
    const { clock, minute } = setup({ booksEnabled: () => false, hasRoom: () => gate.open });
    await minute.take('launch', 20);
    gate.open = true;
    clock.now += 64 * S;
    expect(await minute.take('gossip', 20)).toBe(false);
    clock.now += S;
    expect(await minute.take('gossip', 20)).toBe(true);
  });

  /** The loops that share the place, second by second, as they are written. `look` is asked every second, after the books. */
  const play = async (hours: number, options: { gate?: (at: number) => boolean; booksReadAt?: number; others?: boolean; look?: (minute: HistoryMinute, now: number, sent: () => void) => Promise<void> } = {}) => {
    const { gate = () => true, booksReadAt = T - 10 * MINUTE, others = true, look } = options;
    // The books loop: a look every 15 s, a pair due 5 min after its last read, 4 s between two calls, each asked of the place, none over the gate.
    const tried = Array.from({ length: 30 }, () => booksReadAt);
    const { clock, minute } = setup({ books: async () => copyOf(tried), hasRoom: () => gate(clock.now - T) });
    const sent: { at: number; weight: number; result: boolean }[] = [];
    const auctions = new Set<number>();
    const between: number[] = [];
    let queue: number[] = [];
    let lastCall = 0;
    let resultAt = 0;
    let nextAt = 0;
    for (; clock.now < T + hours * HOUR_MS; clock.now += S) {
      const at = clock.now - T;
      if (at % (15 * S) === 0 && queue.length === 0) queue = tried.flatMap((time, i) => (clock.now - time >= 5 * MINUTE ? [i] : [])).sort((a, b) => tried[a] - tried[b]);
      if (!gate(at)) queue = [];
      if (queue.length > 0 && clock.now - lastCall >= 4 * S && minute.takeBook()) {
        const pair = queue.shift()!;
        if (tried[pair] > T) between.push((clock.now - tried[pair]) / MINUTE);
        tried[pair] = lastCall = clock.now;
        sent.push({ at, weight: 2, result: false });
      }
      // The results: a look every 10 s, 30 s between two.
      if (others && at % (10 * S) === 0 && clock.now - resultAt >= 30 * S && (await minute.takeResult())) {
        resultAt = clock.now;
        sent.push({ at, weight: 20, result: true });
      }
      if (others && at % (5 * S) === 2 * S && at >= nextAt && (await minute.take('gossip', 20))) {
        sent.push({ at, weight: 20, result: false });
        const auction = Math.floor(at / (3 * MINUTE));
        auctions.add(auction);
        nextAt = (auction + 1) * 3 * MINUTE + 10 * S;
      }
      await look?.(minute, clock.now, () => sent.push({ at, weight: 20, result: false }));
    }
    const busiest = Math.max(...sent.map(({ at }) => sent.filter((row) => row.at >= at && row.at < at + MINUTE).reduce((sum, { weight }) => sum + weight, 0)));
    between.sort((a, b) => a - b);
    // Minutes between two reads of a pair: the middle one, and the one 95 in 100 are under.
    const books = { middle: between[Math.floor(between.length / 2)], most: between[Math.floor(between.length * 0.95)] };
    return { busiest, auctions: auctions.size, results: sent.filter(({ result }) => result).length, books };
  };

  it('over a day beside the books and a queue of results that never ends, never passes the paper figure and misses few auctions', async () => {
    const { busiest, auctions, results, books } = await play(24);
    // 855 + 40 on paper: the results do not come on top of the books.
    expect(busiest).toBeLessThanOrEqual(HISTORY_MINUTE_MAX_WEIGHT);
    expect(auctions).toBeGreaterThan(0.95 * 480);
    // About 200 outcomes leave the list a day.
    expect(results).toBeGreaterThan(600);
    // What the books lose to the others: a pass takes longer, a pair is still read about every 5 minutes.
    const alone = (await play(24, { others: false })).books;
    expect(books.most - alone.most).toBeLessThan(0.5);
  });

  describe('the daily check of the HYPE launch wallets, on a backend whose weight minutes are full', () => {
    /**
     * The gate as the assembled build had it on 2026-12-30, 48 minutes long: one minute over 800, from its 52nd second, then one
     * far under it, which stays shut because the last one was over. The timer of the meter ran late: 64 s a minute.
     */
    const busyGate = (at: number): boolean => at % (128 * S) >= 64 * S && at % (128 * S) < 116 * S;
    const holders = (hype: number) => ({ holders: { '0xa': hype }, lastUpdate: T / 1_000, holdersCount: 1 });

    /** The real check, looking at its real pace from `startAt` on. @returns the minute it was saved at, null when it never was. */
    const checkOver = async (hours: number, startAt: number, gate: (at: number) => boolean) => {
      let savedAt: number | null = null;
      let now = T;
      let ask: () => Promise<boolean> = async () => false;
      const service = new HypeLaunchService({
        load: async () => null,
        save: async () => void (savedAt ??= (now - T) / MINUTE),
        minute: () => ask(),
        tokenDetails: async () => ({ circulatingSupply: '1', genesis: { userBalances: [['0xa', '2']] } }),
        lists: async () => [holders(1), holders(1)],
        lock: async (_key, _ttl, run) => run().then(() => true),
        now: () => now,
      } as HypeLaunchDeps);
      const day = await play(hours, {
        gate,
        booksReadAt: 0,
        look: async (minute, time, sent) => {
          if (savedAt !== null || (time - T) % HYPE_LAUNCH_LOOK_MS !== startAt % HYPE_LAUNCH_LOOK_MS || time - T < startAt) return;
          now = time;
          ask = async () => {
            const given = await minute.take('launch', 20);
            if (given) sent();
            return given;
          };
          await service.tick();
        },
      });
      return { savedAt, ...day };
    };

    it('gets in at the next opening of the gate whatever the second it starts at, in the same 40 a minute', async () => {
      for (const startAt of [70, 71, 93, 116, 139]) {
        const { savedAt, busiest } = await checkOver(1, startAt * S, busyGate);
        expect(savedAt! - startAt / 60).toBeLessThan(4);
        expect(busiest).toBeLessThanOrEqual(HISTORY_MINUTE_MAX_WEIGHT);
      }
    });

    it('is made within its day when the gate stays shut for 20 hours', async () => {
      const { savedAt, busiest, auctions } = await checkOver(24, 70 * S, (at) => at >= 20 * HOUR_MS && busyGate(at));
      expect(savedAt).toBeGreaterThanOrEqual(20 * 60);
      expect(savedAt).toBeLessThan(20 * 60 + 5);
      expect(busiest).toBeLessThanOrEqual(HISTORY_MINUTE_MAX_WEIGHT);
      // It goes first once: the auctions have the places after it.
      expect(auctions).toBeGreaterThan(0);
    });

    /** Every recorder of the place, as written, each at its real pace. @returns the minute of each thing stored. */
    const recordersOver = async (hours: number, gate: (at: number) => boolean, flowsReadTo?: number) => {
      let now = T;
      let current: { minute: HistoryMinute; sent: () => void } | null = null;
      const place = async (reader: 'launch' | 'supply' | 'flows', weight: number): Promise<boolean> => {
        const given = await current!.minute.take(reader, weight);
        if (given) current!.sent();
        return given;
      };
      const at = (): number => (now - T) / MINUTE;
      const lock: DailyRecorderDeps['lock'] = async (_key, _ttl, run) => run().then(() => true);
      const stored = { launch: [] as number[], supply: [] as number[], flows: new Map<number, number>() };

      const launch = new HypeLaunchService({
        load: async () => (stored.launch.length > 0 ? { readAt: T + stored.launch[stored.launch.length - 1] * MINUTE, data: {} } : null),
        save: async () => void stored.launch.push(at()),
        minute: (weight: number) => place('launch', weight),
        tokenDetails: async () => ({ circulatingSupply: '1', genesis: { userBalances: [['0xa', '2']] } }),
        lists: async () => [holders(1), holders(1)],
        lock,
        now: () => now,
      } as unknown as HypeLaunchDeps);

      const days = new Set<string>();
      const token = { maxSupply: '1000000000', totalSupply: '900000000', circulatingSupply: '300000000', futureEmissions: '100000000', nonCirculatingUserBalances: [], genesis: { userBalances: [['0xa', '2']] } };
      const supply = new DailyRecorder<HypeSupplyDayRow>(
        {
          name: 'supply',
          lockKey: 'k',
          enabled: () => true,
          lookMs: PLACE_LOOK_MS,
          row: (day) => readSupplyDay(day, { held: async () => null, tokenDetails: async () => token, systemBalances: async () => ({ balances: [{ coin: 'HYPE', token: 150, total: '5' }] }), minute: (weight) => place('supply', weight), now: () => now }),
          table: { has: async (day) => days.has(day), save: async ({ day }) => (days.add(day), stored.supply.push(at()), true), deleteBefore: async () => 0 },
        },
        { lock, now: () => now }
      );

      // The ledger of the USDC route as on 2026-12-29: about 800 rows an hour, 2,000 a page.
      const copies = new Map<string, string>();
      if (flowsReadTo) copies.set(copyKey('flows'), JSON.stringify({ readAt: flowsReadTo, data: { hours: {}, readTo: flowsReadTo, target: flowsReadTo } }));
      const ledger = async (_user: string, startTime: number, endTime = now) => {
        const step = HOUR_MS / 800;
        const from = Math.ceil(startTime / step) * step;
        return Array.from({ length: Math.min(LEDGER_PAGE_ROWS, Math.max(0, Math.floor((endTime - from) / step) + 1)) }, (_, i) => ({ time: from + i * step, hash: '0x', delta: { type: 'other' } }));
      };
      const stable = new StablecoinsService({
        storage: { load: async (key: string) => copies.get(key) ?? null, save: async (key: string, value: string) => void copies.set(key, value) },
        now: () => now,
        enabled: () => true,
        upstream: { hyperliquid: { ledger }, hasRoom: () => true },
      } as unknown as StableServiceDeps);
      const flows = new HourlyRecorder(
        stableFlowHourlyRecord({
          copy: (mayRead) => stable.flowHours(mayRead),
          repository: { save: async (rows) => (rows.forEach(({ hourMs }) => stored.flows.set((hourMs - T) / HOUR_MS, at())), rows.length), deleteBefore: async () => 0 },
          place: () => place('flows', 20),
        }),
        { lock, now: () => now }
      );

      const loops = [() => launch.tick(), () => supply.tick(), () => flows.tick()];
      const day = await play(hours, {
        gate,
        booksReadAt: 0,
        look: async (minute, time, sent) => {
          now = time;
          current = { minute, sent };
          await loops[((time - T) / S) % 5]?.();
        },
      });
      return { stored, ...day };
    };

    it('lets every recorder finish within its period: the day for the launch check and the supply, the hour for the flows', async () => {
      const { stored, busiest, auctions, results, books } = await recordersOver(6, busyGate);
      expect(busiest).toBeLessThanOrEqual(HISTORY_MINUTE_MAX_WEIGHT);
      expect([stored.launch.length, stored.supply.length]).toEqual([1, 1]);
      expect(Math.max(...stored.launch, ...stored.supply)).toBeLessThan(10);
      // Hours 0 to 4 end while it runs, after the 24 hours of the first copy: each is written before the next one ends.
      for (const hour of [0, 1, 2, 3, 4]) expect(stored.flows.get(hour)).toBeLessThan((hour + 2) * 60);
      // The gossip auctions, behind them: nearly one every 3 minutes, on a gate open 40 % of the time.
      expect(auctions).toBeGreaterThan(0.8 * 120);
      // The HIP-4 results have their turns.
      expect(results).toBeGreaterThan(36);
      const alone = (await play(6, { gate: busyGate, booksReadAt: 0, others: false })).books;
      expect([books.middle - alone.middle < 0.5, books.most - alone.most < 3]).toEqual([true, true]);
    });

    it('lets them all finish after a gate shut for 45 minutes in every hour', async () => {
      const { stored, busiest } = await recordersOver(6, (at) => at % HOUR_MS >= 45 * MINUTE && busyGate(at), T);
      expect(busiest).toBeLessThanOrEqual(HISTORY_MINUTE_MAX_WEIGHT);
      expect([stored.launch.length, stored.supply.length]).toEqual([1, 1]);
      for (const hour of [0, 1, 2, 3, 4]) expect(stored.flows.get(hour)).toBeLessThan((hour + 2) * 60);
    });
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
