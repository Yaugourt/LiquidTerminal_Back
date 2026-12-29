import { STOP_BOOK_KEY, STOP_BOOK_SLOT_MS, STOP_BOOK_TRIES, STOP_BOOK_UNANSWERED_PER_DAY } from '../../../src/constants/perps.stop-book';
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

const order = (coin: string, side: 'A' | 'B', triggerPx: string, sz: string, orderType = 'Stop Market') => ({ oid: 1, coin, user: '0xabc', side, triggerPx, limitPx: triggerPx, sz, orderType });
/** An answer in the assumed shape, `rows` stops of one dollar each under the price of 100. */
const bookOf = (coin: string, rows = 2) => ({ height: 1, timestamp_ms: NOW, markets: [{ coin, orders: Array.from({ length: rows }, () => order(coin, 'A', '95', '1')) }] });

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

  it('on, posts one coin to the relay with the key', async () => {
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
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, options] = upstream.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
    expect(url).toMatch(/\/info$/);
    expect(options.body).toBe('{"type":"tpslBook","coins":["BTC"]}');
    expect(options.headers['X-API-Key']).toBe('test-key');
    expect(JSON.parse(store.get(STOP_BOOK_KEY)!).books.BTC.data.stops).toBe(2);
    snapshot.mockRestore();
  });
});

describe('an answer', () => {
  it('is put by level, take profits left out, whole positions and far stops counted apart', () => {
    const data = readStopBook(
      {
        markets: [
          {
            coin: 'BTC',
            orders: [
              order('BTC', 'A', '98', '2'),
              order('BTC', 'A', '97.6', '1', 'Stop Limit'),
              order('BTC', 'B', '105', '0.5'),
              order('BTC', 'B', '100.4', '1'),
              order('BTC', 'A', '50', '1'),
              order('BTC', 'B', '190', '1'),
              order('BTC', 'A', '90', '0.0'),
              order('BTC', 'B', '110', '3', 'Take Profit Market'),
            ],
          },
        ],
      },
      'BTC',
      100
    )!;
    const level = (offset: number) => data.levels.find((entry) => entry.offset === offset)!;
    expect(data.levels).toHaveLength(41);
    expect(level(-0.02).sell).toEqual({ count: 2, usd: 293.6 });
    expect(level(0.05).buy).toEqual({ count: 1, usd: 52.5 });
    expect(level(0).buy).toEqual({ count: 1, usd: 100.4 });
    expect(data).toMatchObject({ price: 100, stops: 7, noSize: 1, beyond: { sell: { count: 1, usd: 50 }, buy: { count: 1, usd: 190 } } });
  });

  it('with no order is a book with no stop', () => {
    expect(readStopBook({ markets: [] }, 'BTC', 100)).toMatchObject({ stops: 0 });
  });

  it.each([
    ['no list of markets', { levels: [] }],
    ['a list', [order('BTC', 'A', '98', '2')]],
    ['another coin', { markets: [{ coin: 'ETH', orders: [] }] }],
    ['two markets', { markets: [{ coin: 'BTC', orders: [] }, { coin: 'ETH', orders: [] }] }],
    ['a side it does not have', { markets: [{ coin: 'BTC', orders: [{ ...order('BTC', 'A', '98', '2'), side: 'sell' }] }] }],
    ['a number where a text is expected', { markets: [{ coin: 'BTC', orders: [{ ...order('BTC', 'A', '98', '2'), triggerPx: 98 }] }] }],
    ['a type of order it does not have', { markets: [{ coin: 'BTC', orders: [order('BTC', 'A', '98', '2', 'Limit')] }] }],
  ])('of another shape is refused: %s', (_name, payload) => {
    expect(readStopBook(payload, 'BTC', 100)).toBeNull();
  });

  it('is counted by its rows, at least the flat rate', () => {
    expect(answerRows(bookOf('BTC', 3000))).toBe(3000);
    expect(answerRows({ levels: [new Array(7), new Array(9)] })).toBe(9);
    expect([stopBookCredits(0), stopBookCredits(10), stopBookCredits(3000)]).toEqual([3, 3, 302]);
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

  it('writes the try and the credits expected before the call, and makes none when they cannot be written', async () => {
    let written: StopBookStore | null = null;
    const w = world();
    w.deps.book = async (coin) => {
      written = w.kept();
      return bookOf(coin);
    };
    await w.service.step();
    expect(written).toMatchObject({ tries: { calls: 1, failedAt: NOW }, spent: { credits: 3 } });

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

  it('stops at the credit ceiling counted from the size of the answers', async () => {
    // 3,000 rows is 302 credits: the first answer passes the ceiling of 100 once, nothing follows it.
    const w = world({}, 3000);
    await w.run(5);
    expect(w.asked).toEqual(['BTC']);
    expect(w.kept().spent.credits).toBe(302);
    let answer = await w.read();
    expect(answer.markets[0].block).toMatchObject({ status: 'ok', reasons: [STOP_BOOK_REASON.CEILING] });
    expect(answer.markets[1].block).toMatchObject({ status: 'unavailable', reasons: [STOP_BOOK_REASON.CEILING] });
    // The next day BTC is known to cost 302 and is not asked; ETH, not measured yet, is.
    w.clock.now = NOW + 24 * HOUR;
    await w.run(5);
    expect(w.asked).toEqual(['BTC', 'ETH']);
    answer = await w.read();
    expect(answer.markets[0].block.status).toBe('stale');
  });

  it('never goes past a ceiling it knows it would pass', async () => {
    let ceiling = 1000;
    const w = world({ ceiling: () => ceiling }, 3000);
    await w.run(6);
    expect(w.asked).toEqual(['BTC', 'ETH', 'HYPE']);
    w.clock.now += STOP_BOOK_SLOT_MS;
    await w.run(3);
    // 906 spent, 302 more would pass 1,000.
    expect(w.asked).toHaveLength(3);
    ceiling = 0;
    w.clock.now += 24 * HOUR;
    await w.run(3);
    expect(w.asked).toHaveLength(3);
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
    expect(w.kept().spent.credits).toBe(3 * STOP_BOOK_UNANSWERED_PER_DAY);
  });

  it('has a most of calls a day', async () => {
    const w = world();
    w.store.set(STOP_BOOK_KEY, JSON.stringify({ tries: { day: '2026-12-29', calls: STOP_BOOK_TRIES.perDay, failedAt: null } }));
    await w.run(3);
    expect(w.asked).toHaveLength(0);
  });

  it('stops for good on an answer of another shape', async () => {
    const asked = jest.fn(async () => ({ coin: 'BTC', levels: [[], []] }));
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
