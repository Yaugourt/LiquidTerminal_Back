import { NEW_MARKET_VOLUME_KEY, NEW_MARKET_VOLUME_READS_PER_RUN } from '../../../src/constants/hip3.new-market-volume';
import { NEW_MARKET_VOLUME_REASON, hip3NewMarketVolumeSchema, type Hip3NewMarketVolume } from '../../../src/contracts/hip3/new-market-volume';
import { CandlesDeferred } from '../../../src/services/candles/background-candles';
import type { Listing } from '../../../src/services/hip3/hip3.new-market-volume';
import { NewMarketVolumeService, type NewMarketVolumeDeps } from '../../../src/services/hip3/hip3.new-market-volume.service';

jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 29, 10, 7);
const TABLE_FROM = Date.UTC(2026, 11, 8);
const on = (date: string) => Date.parse(`${date}T12:00:00Z`);
const listing = (market: string, date: string, over: Partial<Listing> = {}): Listing => ({ market, dex: market.split(':')[0], status: 'ok', time: on(date), ...over });
/** OLD: every day is before the table. MID: its day 30 is in it. NEW: all of it. */
const LISTINGS = [
  listing('xyz:OLD', '2026-01-10'),
  listing('xyz:MID', '2026-11-20'),
  listing('xyz:NEW', '2026-12-20'),
  listing('xyz:OLD', '2026-05-01'),
  listing('xyz:FAILED', '2026-01-01', { status: 'failed' }),
  listing('NODEX', '2026-01-01', { dex: null }),
];

/** A candle each day of the window: the day of the month is its dollars. */
const candlesOf = (from: number, to: number) => {
  const rows = [];
  for (let t = from; t <= to; t += DAY) rows.push({ t, c: '1', v: String(new Date(t).getUTCDate()) });
  return rows;
};

function world(over: Partial<NewMarketVolumeDeps> = {}) {
  const clock = { now: START };
  const store = new Map<string, string>();
  const calls: [string, number, number][] = [];
  const deps: NewMarketVolumeDeps = {
    storage: { load: async (key) => store.get(key) ?? null, save: async (key, value) => void store.set(key, value) },
    candles: async (market, from, to) => {
      calls.push([market, from, to]);
      return candlesOf(from, to);
    },
    listings: async () => LISTINGS,
    volumes: async (hours) => new Map(hours.filter(({ hourMs }) => hourMs >= TABLE_FROM).map(({ market, hourMs }) => [`${market}|${hourMs}`, 1000])),
    lock: async (_key, _ttl, run) => {
      await run();
      return true;
    },
    enabled: () => true,
    now: () => clock.now,
    ...over,
  };
  const service = new NewMarketVolumeService(deps);
  const read = async (): Promise<Hip3NewMarketVolume> => hip3NewMarketVolumeSchema.parse(JSON.parse((await service.answer()).json).data);
  const run = async (ms: number) => {
    for (const end = clock.now + ms; clock.now < end; clock.now += 10 * 60_000) await service.step();
  };
  return { service, store, calls, clock, deps, read, run };
}

describe('the switch', () => {
  const name = 'HIP3_NEW_MARKET_VOLUME_ENABLED';
  afterEach(() => delete process.env[name]);

  it.each([undefined, 'false', '1', ''])('is off with %j: no timer, no read of anything, and an answer that says so', async (value) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    const timers = jest.spyOn(global, 'setInterval');
    const service = new NewMarketVolumeService();
    service.startPolling();
    await service.step();
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();
    const answer = hip3NewMarketVolumeSchema.parse(JSON.parse((await service.answer()).json).data);
    expect(answer.block).toMatchObject({ status: 'unavailable', reasons: [NEW_MARKET_VOLUME_REASON.OFF], data: null });
  });
});

describe('the reads', () => {
  it('asks only for the days our table does not hold, one read a market', async () => {
    const w = world();
    await w.run(HOUR);
    expect(w.calls.map(([market]) => market).sort()).toEqual(['xyz:MID', 'xyz:OLD']);
    const of = (market: string) => w.calls.find(([name]) => name === market)!;
    // OLD: day 1 to day 90 after 10 January. MID: days 1 and 7 after 20 November; its day 30 is in the table.
    expect(of('xyz:OLD').slice(1)).toEqual([Date.UTC(2026, 0, 11), Date.UTC(2026, 3, 11) - 1]);
    expect(of('xyz:MID').slice(1)).toEqual([Date.UTC(2026, 10, 21), Date.UTC(2026, 10, 28) - 1]);
    const { block } = await w.read();
    expect(block.status).toBe('ok');
    expect(block.data).toMatchObject({ pending: 0, fromCandles: 6, fromTable: 3 });
    expect(block.data?.markets).toEqual([
      { id: 'xyz:OLD', listed: '2026-01-10', d1: 11, d7: 17, d30: 9, d90: 10 },
      { id: 'xyz:MID', listed: '2026-11-20', d1: 21, d7: 27, d30: 1000, d90: null },
      { id: 'xyz:NEW', listed: '2026-12-20', d1: 1000, d7: 1000, d30: null, d90: null },
    ]);
  });

  it('is nothing more on the next days, and nothing more after a restart', async () => {
    const w = world();
    await w.run(HOUR);
    await w.run(40 * DAY);
    await new NewMarketVolumeService(w.deps).step();
    expect(w.calls).toHaveLength(2);
    // The later days of the young markets came from the table.
    expect((await w.read()).block.data?.markets[2].d30).toBe(1000);
  });

  it('records nothing while the provider does not answer, and has the figures once it does', async () => {
    // An outage of a few hours: many failures in a row.
    let down = true;
    let tries = 0;
    const w = world({ listings: async () => [LISTINGS[0]] });
    const good = w.deps.candles;
    w.deps.candles = async (market, from, to) => {
      tries += 1;
      if (down) throw new Error('502');
      return good(market, from, to);
    };
    await w.run(30 * 60_000);
    expect(tries).toBe(1);
    await w.run(10 * HOUR);
    // The wait doubles after each failure: 1, 2, 4 h.
    expect(tries).toBe(4);
    expect(JSON.parse(w.store.get(NEW_MARKET_VOLUME_KEY)!).markets['xyz:OLD'].points).toEqual({});
    expect((await w.read()).block.reasons).toEqual([NEW_MARKET_VOLUME_REASON.NOT_READ]);
    down = false;
    await w.run(DAY);
    expect((await w.read()).block.data).toMatchObject({ pending: 0, markets: [{ id: 'xyz:OLD', d1: 11, d7: 17, d30: 9, d90: 10 }] });
  });

  it('asks a market that never answers once a day, and the others meanwhile', async () => {
    let tries = 0;
    const w = world();
    const good = w.deps.candles;
    w.deps.candles = async (market, from, to) => {
      if (market !== 'xyz:OLD') return good(market, from, to);
      tries += 1;
      throw new Error('500');
    };
    await w.service.step();
    expect(tries).toBe(1);
    expect(w.calls.map(([market]) => market)).toEqual(['xyz:MID']);
    await w.run(5 * DAY);
    const before = tries;
    await w.run(10 * DAY);
    expect(tries - before).toBe(10);
  });

  it('records a day with no candle and does not ask it again', async () => {
    let tries = 0;
    const w = world({
      candles: async () => {
        tries += 1;
        return [];
      },
    });
    await w.run(2 * DAY);
    expect(tries).toBe(2);
    expect((await w.read()).block.data?.markets.map((market) => market.id)).toEqual(['xyz:MID', 'xyz:NEW']);
  });

  it('reads ten markets a look at most', async () => {
    const many = Array.from({ length: 25 }, (_, i) => listing(`xyz:M${i}`, '2026-01-10'));
    const w = world({ listings: async () => many });
    for (const expected of [NEW_MARKET_VOLUME_READS_PER_RUN, 2 * NEW_MARKET_VOLUME_READS_PER_RUN, 25, 25]) {
      await w.service.step();
      expect(w.calls).toHaveLength(expected);
    }
  });

  it('counts nothing while the minute has no room, and reads at the next look', async () => {
    const w = world();
    const good = w.deps.candles;
    let room = false;
    w.deps.candles = async (market, from, to) => {
      if (!room) throw new CandlesDeferred();
      return good(market, from, to);
    };
    await w.run(3 * HOUR);
    expect(Object.values(JSON.parse(w.store.get(NEW_MARKET_VOLUME_KEY)!).markets)).not.toContainEqual(expect.objectContaining({ fails: 1 }));
    room = true;
    await w.service.step();
    expect(w.calls).toHaveLength(2);
  });

  it('is nothing when the record cannot be written or read, or our table cannot be read', async () => {
    for (const over of [
      { storage: { load: async () => null, save: async () => Promise.reject(new Error('Redis is away')) } },
      { storage: { load: async () => Promise.reject(new Error('Redis is away')), save: async () => undefined } },
      { volumes: async () => Promise.reject(new Error('the database is away')) },
    ]) {
      const w = world(over);
      await w.run(DAY);
      expect(w.calls).toHaveLength(0);
    }
  });

  it('waits for the registrations, and is never started by a visitor', async () => {
    const w = world({ listings: async () => null });
    await w.run(DAY);
    expect((await w.read()).block.reasons).toEqual([NEW_MARKET_VOLUME_REASON.NOT_READ]);
    expect(w.calls).toHaveLength(0);
  });
});
