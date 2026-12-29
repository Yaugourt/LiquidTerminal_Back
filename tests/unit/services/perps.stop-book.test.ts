import { STOP_BOOK_KEY, STOP_BOOK_LOOKBACK_DAYS, STOP_BOOK_SLOT_MS, STOP_BOOK_TRIES, STOP_BOOK_UNANSWERED_PER_DAY } from '../../../src/constants/perps.stop-book';
import { STOP_BOOK_REASON, stopBookSchema, type StopBook } from '../../../src/contracts/perps/stop-book';
import { answerRows, readStopBook, stopBookCredits, type StopBookStore } from '../../../src/services/perps/perps.stop-book';
import { PerpsStopBookService, type StopBookDeps } from '../../../src/services/perps/perps.stop-book.service';
import { PerpsSnapshotService, type PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';

process.env.HL_INDEXER_API_KEY = 'test-key';
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockRedis = jest.fn();
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: async () => null, set: async () => undefined, subscribe: async () => undefined, isHealthy: () => true, getClient: () => mockRedis() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 29, 6, 1);

/** A level as HypeDexer documents it; a stop unless `takes`. */
const level = (side: 'A' | 'B', triggerPx: string, totalSz: string, nOrders = 1, takes = false) => ({
  side,
  triggerCondition: `Price ${(side === 'A') === takes ? 'above' : 'below'} ${triggerPx}`,
  triggerPx,
  isPositionTpsl: totalSz === '0',
  totalSz,
  nOrders,
});
/** The example of the provider's page on `tpslBook`, word for word (docs.hypedexer.com, 2026-12-29). */
const DOCUMENTED = {
  coin: 'ETH',
  levels: [
    { side: 'A', triggerCondition: 'Price above 44000', triggerPx: '44000', isPositionTpsl: true, totalSz: '0', nOrders: 1 },
    { side: 'B', triggerCondition: 'Price above 22399', triggerPx: '22399', isPositionTpsl: false, totalSz: '0.8552', nOrders: 1 },
  ],
};
/** An answer of `rows` levels, each one stop under the price of 100. */
const bookOf = (coin: string, rows = 2) => ({ coin, levels: Array.from({ length: rows }, () => level('A', '95', '1')) });

interface World {
  service: PerpsStopBookService;
  store: Map<string, string>;
  asked: string[];
  clock: { now: number };
  deps: StopBookDeps;
  kept: () => StopBookStore;
  read: () => Promise<StopBook>;
  run: (times: number) => Promise<void>;
}
function world(over: Partial<StopBookDeps> = {}, rows = 2): World {
  const clock = { now: NOW };
  const store = new Map<string, string>();
  const asked: string[] = [];
  const deps: StopBookDeps = {
    storage: { load: async (key) => store.get(key) ?? null, save: async (key, value) => void store.set(key, value) },
    book: async (coin) => {
      asked.push(coin);
      return bookOf(coin, rows);
    },
    price: async () => 100,
    lock: async (_key, _ttl, run) => {
      await run();
      return true;
    },
    enabled: () => true,
    ceiling: () => 100,
    perCall: () => 5,
    now: () => clock.now,
    ...over,
  };
  const service = new PerpsStopBookService(deps);
  const kept = () => JSON.parse(store.get(STOP_BOOK_KEY)!) as StopBookStore;
  const read = async () => {
    clock.now += 31_000;
    return stopBookSchema.parse(JSON.parse((await service.answer()).json).data);
  };
  const run = async (times: number) => {
    for (let i = 0; i < times; i++) await service.step();
  };
  return { service, store, asked, clock, deps, kept, read, run };
}

describe('the switch', () => {
  const realFetch = global.fetch;
  const upstream = jest.fn();
  beforeAll(() => {
    global.fetch = upstream as unknown as typeof fetch;
  });
  afterAll(() => {
    global.fetch = realFetch;
    delete process.env.PERPS_STOP_BOOK_ENABLED;
    delete process.env.PERPS_STOP_BOOK_CREDITS_PER_CALL;
  });

  it.each([undefined, 'false', '1', '', 'yes'])('is off with %p: nothing is started, asked or read', async (value) => {
    if (value === undefined) delete process.env.PERPS_STOP_BOOK_ENABLED;
    else process.env.PERPS_STOP_BOOK_ENABLED = value;
    const timer = jest.spyOn(global, 'setInterval');
    const service = new PerpsStopBookService();
    service.startPolling();
    await service.step();
    const answer = stopBookSchema.parse(JSON.parse((await service.answer()).json).data);
    expect(answer.markets.map((market) => [market.coin, market.block.reasons])).toEqual(['BTC', 'ETH', 'HYPE'].map((coin) => [coin, [STOP_BOOK_REASON.OFF]]));
    expect(timer).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
    expect(mockRedis).not.toHaveBeenCalled();
    timer.mockRestore();
  });

  it('on, asks nothing until the most a call may cost is declared, then posts one coin to the relay with the key', async () => {
    process.env.PERPS_STOP_BOOK_ENABLED = 'true';
    const store = new Map<string, string>();
    mockRedis.mockReturnValue({
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      },
      eval: async () => 1,
    });
    const snapshot = jest.spyOn(PerpsSnapshotService.getInstance(), 'get').mockImplementation(async () => ({ inputs: { nativeAt: Date.now() }, perps: { rows: [{ id: 'BTC', markPx: 100 }] } }) as unknown as PerpsSnapshot);
    upstream.mockResolvedValue(new Response(JSON.stringify(bookOf('BTC')), { status: 200 }));
    await new PerpsStopBookService().step();
    expect(upstream).not.toHaveBeenCalled();
    process.env.PERPS_STOP_BOOK_CREDITS_PER_CALL = '50';
    await new PerpsStopBookService().step();
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, options] = upstream.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
    expect(url).toMatch(/\/info$/);
    expect(options.body).toBe(`{"type":"tpslBook","coin":"BTC","lookbackDays":${STOP_BOOK_LOOKBACK_DAYS}}`);
    expect(options.headers['X-API-Key']).toBe('test-key');
    expect(JSON.parse(store.get(STOP_BOOK_KEY)!).books.BTC.data.stops).toBe(2);
    snapshot.mockRestore();
  });
});

describe('an answer', () => {
  it('of the documented example is read: the take profit left out, the buy stop counted', () => {
    expect(readStopBook(DOCUMENTED, 'ETH', 20_000)).toMatchObject({ stops: 1, noSize: 0, beyond: { sell: { count: 0, usd: 0 }, buy: { count: 0, usd: 0 } } });
    expect(readStopBook(DOCUMENTED, 'ETH', 20_000)!.levels.find((entry) => entry.offset === 0.12)!.buy).toEqual({ count: 1, usd: 19155.62 });
  });

  it('is put by level, take profits left out, whole positions and far stops counted apart', () => {
    const data = readStopBook(
      {
        coin: 'BTC',
        levels: [
          level('B', '190', '1'),
          level('B', '110', '3', 1, false),
          level('B', '105', '0.5', 4),
          level('B', '100.4', '1'),
          level('A', '103', '9', 7, true),
          level('A', '98', '2', 3),
          level('A', '97.6', '1'),
          level('B', '94', '8', 2, true),
          level('A', '90', '0', 6),
          level('A', '50', '1'),
        ],
      },
      'BTC',
      100
    )!;
    const at = (offset: number) => data.levels.find((entry) => entry.offset === offset)!;
    expect(data.levels).toHaveLength(41);
    expect(at(-0.02).sell).toEqual({ count: 4, usd: 293.6 });
    expect(at(0.03).sell).toEqual({ count: 0, usd: 0 });
    expect(at(-0.06).buy).toEqual({ count: 0, usd: 0 });
    expect(at(0.05).buy).toEqual({ count: 4, usd: 52.5 });
    expect(at(0.1).buy).toEqual({ count: 1, usd: 330 });
    expect(at(0).buy).toEqual({ count: 1, usd: 100.4 });
    expect(data).toMatchObject({ price: 100, stops: 18, noSize: 6, beyond: { sell: { count: 1, usd: 50 }, buy: { count: 1, usd: 190 } } });
  });

  it('with no order is a book with no stop', () => {
    expect(readStopBook({ coin: 'BTC', levels: [] }, 'BTC', 100)).toMatchObject({ stops: 0 });
  });

  it.each([
    ['no levels', { coin: 'BTC', markets: [] }],
    ['a list', [level('A', '98', '2')]],
    ['another coin', { coin: 'ETH', levels: [] }],
    ['a side it does not have', { coin: 'BTC', levels: [{ ...level('A', '98', '2'), side: 'sell' }] }],
    ['a number where a text is expected', { coin: 'BTC', levels: [{ ...level('A', '98', '2'), triggerPx: 98 }] }],
    ['a condition it does not have', { coin: 'BTC', levels: [{ ...level('A', '98', '2'), triggerCondition: 'N/A' }] }],
    ['no number of orders', { coin: 'BTC', levels: [{ ...level('A', '98', '2'), nOrders: undefined }] }],
  ])('of another shape is refused: %s', (_name, payload) => {
    expect(readStopBook(payload, 'BTC', 100)).toBeNull();
  });

  it('is counted by its levels, whatever its shape', () => {
    expect(answerRows(bookOf('BTC', 3000))).toBe(3000);
    expect(answerRows({ result: { levels: [new Array(7), new Array(9)] } })).toBe(9);
    expect([stopBookCredits(0), stopBookCredits(10), stopBookCredits(11), stopBookCredits(3000)]).toEqual([3, 3, 4, 302]);
  });
});

describe('the paid read', () => {
  it('reads the three markets once each six hours, and a restart reads none again', async () => {
    const w = world();
    await w.run(5);
    expect(w.asked).toEqual(['BTC', 'ETH', 'HYPE']);
    await new PerpsStopBookService(w.deps).step();
    expect(w.asked).toHaveLength(3);
    w.clock.now += STOP_BOOK_SLOT_MS;
    await w.run(5);
    expect(w.asked).toHaveLength(6);
    expect(w.kept().spent).toEqual({ day: '2026-12-29', credits: 18 });
  });

  it('36 credits a day when the answers are small', async () => {
    const w = world();
    w.clock.now = Date.UTC(2026, 11, 29, 0, 1);
    for (let i = 0; i < 24 * 12; i++) {
      await w.service.step();
      w.clock.now += 5 * 60_000;
    }
    expect(w.asked).toHaveLength(12);
    expect(w.kept().spent.credits).toBe(36);
  });

  it('writes the try and the most a call may cost before the call, and makes none when they cannot be written', async () => {
    let written: StopBookStore | null = null;
    const w = world();
    w.deps.book = async (coin) => {
      written = w.kept();
      return bookOf(coin);
    };
    await w.service.step();
    expect(written).toMatchObject({ tries: { calls: 1, failedAt: NOW }, spent: { credits: 5 } });
    expect(w.kept().spent.credits).toBe(3);

    const asked = jest.fn();
    const stuck = world({
      book: asked,
      storage: {
        load: async () => null,
        save: async () => {
          throw new Error('Redis is away');
        },
      },
    });
    await stuck.service.step();
    expect(asked).not.toHaveBeenCalled();
  });

  it('makes no call while the most one may cost is not declared', async () => {
    const w = world({ perCall: () => 0 });
    await w.run(5);
    w.clock.now += 24 * HOUR;
    await w.run(5);
    expect(w.asked).toEqual([]);
    expect((await w.read()).markets.map((market) => market.block.reasons)).toEqual([[STOP_BOOK_REASON.CEILING], [STOP_BOOK_REASON.CEILING], [STOP_BOOK_REASON.CEILING]]);
  });

  it('never makes a call that could pass the day ceiling, a first one included', async () => {
    // Each answer costs 42 and 45 is set aside: two calls fit in 100, a third could reach 129.
    let ceiling = 44;
    const w = world({ ceiling: () => ceiling, perCall: () => 45 }, 400);
    await w.run(5);
    expect(w.asked).toEqual([]);
    ceiling = 100;
    await w.run(5);
    expect(w.asked).toEqual(['BTC', 'ETH']);
    expect(w.kept().spent.credits).toBe(84);
    const answer = await w.read();
    expect(answer.markets[0].block).toMatchObject({ status: 'ok', reasons: [STOP_BOOK_REASON.CEILING] });
    expect(answer.markets[2].block).toMatchObject({ status: 'unavailable', reasons: [STOP_BOOK_REASON.CEILING] });
  });

  it('stops on an answer dearer than declared, the next days too, until the figure is raised', async () => {
    let perCall = 50;
    const w = world({ ceiling: () => 1000, perCall: () => perCall }, 3000);
    await w.run(5);
    expect(w.asked).toEqual(['BTC']);
    expect(w.kept().spent.credits).toBe(302);
    w.clock.now += 24 * HOUR;
    await w.run(5);
    expect(w.asked).toHaveLength(1);
    perCall = 310;
    await w.run(5);
    expect(w.asked).toEqual(['BTC', 'ETH', 'HYPE', 'BTC']);
  });

  it('waits after a failed call, counts it, and stops for the day after three with no answer', async () => {
    const asked = jest.fn(async () => {
      throw new Error('down');
    });
    const w = world({ book: asked });
    w.clock.now = Date.UTC(2026, 11, 29, 0, 1);
    for (let i = 0; i < 24 * 12; i++) {
      await w.service.step();
      w.clock.now += 5 * 60_000;
    }
    expect(asked).toHaveBeenCalledTimes(STOP_BOOK_UNANSWERED_PER_DAY);
    expect(w.kept().spent.credits).toBe(5 * STOP_BOOK_UNANSWERED_PER_DAY);
  });

  it('has a most of calls a day', async () => {
    const w = world();
    w.store.set(STOP_BOOK_KEY, JSON.stringify({ tries: { day: '2026-12-29', calls: STOP_BOOK_TRIES.perDay, failedAt: null } }));
    await w.run(3);
    expect(w.asked).toHaveLength(0);
  });

  it('stops for good on an answer of another shape', async () => {
    const asked = jest.fn(async () => ({ coin: 'BTC', markets: [] }));
    const w = world({ book: asked });
    await w.run(3);
    w.clock.now += 24 * HOUR;
    await w.run(3);
    expect(asked).toHaveBeenCalledTimes(1);
    const answer = await w.read();
    for (const market of answer.markets) expect(market.block).toMatchObject({ status: 'unavailable', reasons: [STOP_BOOK_REASON.UNREADABLE] });
  });

  it('pays for nothing without a price to count the levels from', async () => {
    const w = world({ price: async () => null });
    await w.run(3);
    expect(w.asked).toHaveLength(0);
  });

  it('a visit never asks', async () => {
    const w = world();
    const answer = await w.read();
    expect(answer.markets[0].block.reasons).toEqual([STOP_BOOK_REASON.WAITING]);
    expect(w.asked).toHaveLength(0);
  });
});
