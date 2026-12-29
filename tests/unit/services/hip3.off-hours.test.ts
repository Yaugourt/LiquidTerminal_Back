import { OFF_HOURS_KEY } from '../../../src/constants/hip3.off-hours';
import { OFF_HOURS_REASON, hip3OffHoursSchema, type Hip3OffHours } from '../../../src/contracts/hip3/off-hours';
import { CandlesDeferred } from '../../../src/services/candles/background-candles';
import { OffHoursService, type OffHoursDeps } from '../../../src/services/hip3/hip3.off-hours.service';
import { nyClosedHour, nyDayKind, nyMidnight } from '../../../src/services/hip3/nyse-calendar';

jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Tuesday 29 December 2026, 10:07 UTC: 05:07 in New York, so the 28th is its last closed day. */
const START = Date.UTC(2026, 11, 29, 10, 7);
const MARKETS = Array.from({ length: 10 }, (_, i) => `xyz:S${i}`);

/** A candle on every hour of the window: one unit at one dollar. */
const flat = (from: number, to: number) => {
  const rows = [];
  for (let t = Math.ceil(from / HOUR) * HOUR; t <= to; t += HOUR) rows.push({ t, c: '1', v: '1' });
  return rows;
};

function world(over: Partial<OffHoursDeps> = {}) {
  const clock = { now: START };
  const store = new Map<string, string>();
  const calls: [string, number, number][] = [];
  const deps: OffHoursDeps = {
    storage: { load: async (key) => store.get(key) ?? null, save: async (key, value) => void store.set(key, value) },
    candles: async (market, from, to) => {
      calls.push([market, from, to]);
      return flat(from, to);
    },
    stocks: async () => MARKETS,
    lock: async (_key, _ttl, run) => {
      await run();
      return true;
    },
    enabled: () => true,
    now: () => clock.now,
    ...over,
  };
  const service = new OffHoursService(deps);
  const read = async (): Promise<Hip3OffHours> => hip3OffHoursSchema.parse(JSON.parse((await service.answer()).json).data);
  const run = async (ms: number) => {
    for (const end = clock.now + ms; clock.now < end; clock.now += 5 * 60_000) await service.step();
  };
  return { service, store, calls, clock, deps, read, run };
}

describe("New York's clock", () => {
  it('follows daylight saving time', () => {
    expect(nyMidnight('2026-12-29')).toBe(Date.UTC(2026, 11, 29, 5));
    expect(nyMidnight('2026-07-01')).toBe(Date.UTC(2026, 6, 1, 4));
    // The session is 14:00 to 21:00 UTC in winter and 13:00 to 20:00 in summer, the 9:00 hour counted open.
    expect([13, 14, 20, 21].map((hour) => nyClosedHour(Date.UTC(2026, 11, 29, hour)))).toEqual([true, false, false, true]);
    expect([12, 13, 19, 20].map((hour) => nyClosedHour(Date.UTC(2026, 6, 1, hour)))).toEqual([true, false, false, true]);
  });

  it('knows weekends, holidays and early closes', () => {
    expect(['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-28'].map(nyDayKind)).toEqual(['early', 'holiday', 'weekend', 'trading']);
    // 13:00 in New York on an early close.
    expect([17, 18].map((hour) => nyClosedHour(Date.UTC(2026, 11, 24, hour)))).toEqual([false, true]);
    expect(nyClosedHour(Date.UTC(2026, 11, 25, 16))).toBe(true);
  });
});

describe('the switch', () => {
  const name = 'HIP3_OFF_HOURS_ENABLED';
  afterEach(() => delete process.env[name]);

  it.each([undefined, 'false', '1', ''])('is off with %j: no timer, no read of anything, and an answer that says so', async (value) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    const timers = jest.spyOn(global, 'setInterval');
    // The default deps lean on a Redis with no client here and a relay with no key: any read would throw.
    const service = new OffHoursService();
    service.startPolling();
    await service.step();
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();
    const answer = hip3OffHoursSchema.parse(JSON.parse((await service.answer()).json).data);
    expect(answer.block).toMatchObject({ status: 'unavailable', reasons: [OFF_HOURS_REASON.OFF], data: null });
  });
});

describe('the reads', () => {
  it('is one read a market for 30 days once, then one a market for the day before', async () => {
    const w = world();
    await w.run(30 * 60_000);
    expect(w.calls.map(([market]) => market)).toEqual(MARKETS);
    // New York midnight of 29 November to that of 29 December: 30 days.
    for (const [, from, to] of w.calls) expect([from, to]).toEqual([Date.UTC(2026, 10, 29, 5), Date.UTC(2026, 11, 29, 5) - 1]);
    await w.run(3 * DAY);
    expect(w.calls).toHaveLength(40);
    for (const [, from, to] of w.calls.slice(10)) expect(to - from).toBe(DAY - 1);
  });

  it('is not started again by a restart, and resumes a read in progress', async () => {
    const w = world();
    await w.run(30 * 60_000);
    await new OffHoursService(w.deps).step();
    expect(w.calls).toHaveLength(10);
  });

  it('reads the other markets when one fails, waits for it, and leaves it out after half a day of failures', async () => {
    const w = world();
    const good = w.deps.candles;
    let failures = 0;
    w.deps.candles = async (market, from, to) => {
      if (market !== 'xyz:S3') return good(market, from, to);
      failures += 1;
      throw new Error('502');
    };
    await w.service.step();
    expect(failures).toBe(1);
    expect(w.calls.map(([market]) => market)).toEqual(MARKETS.filter((market) => market !== 'xyz:S3'));
    await w.run(30 * 60_000);
    expect(failures).toBe(1);
    await w.run(11 * HOUR + HOUR / 2);
    expect(failures).toBe(12);
    expect(w.calls).toHaveLength(9);
    const { block } = await w.read();
    expect(block.data?.markets).toHaveLength(9);
    expect(block.data?.days.at(-1)).toMatchObject({ day: '2026-12-28', volumeUsd: 9 * 24 });
  });

  it('asks each market once an hour at most while nothing is answered, and records no day', async () => {
    let tries = 0;
    const w = world({
      candles: async () => {
        tries += 1;
        throw new Error('502');
      },
    });
    await w.run(DAY);
    expect(tries).toBeGreaterThanOrEqual(10 * 20);
    expect(tries).toBeLessThanOrEqual(10 * 24);
    expect((await w.read()).block.reasons).toEqual([OFF_HOURS_REASON.NOT_READ]);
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
    expect(JSON.parse(w.store.get(OFF_HOURS_KEY)!)).toMatchObject({ failedAt: {}, job: { fails: {} } });
    room = true;
    await w.service.step();
    expect(w.calls).toHaveLength(10);
  });

  it('is nothing when the record cannot be written or read', async () => {
    for (const storage of [
      { load: async () => null, save: async () => Promise.reject(new Error('Redis is away')) },
      { load: async () => Promise.reject(new Error('Redis is away')), save: async () => undefined },
    ]) {
      const w = world({ storage });
      await w.run(DAY);
      expect(w.calls).toHaveLength(0);
    }
  });

  it('is nothing while the stock markets are not known', async () => {
    const w = world({ stocks: async () => null });
    await w.run(DAY);
    expect(w.calls).toHaveLength(0);
    expect(w.store.has(OFF_HOURS_KEY)).toBe(false);
  });

  it('is never started by a visitor', async () => {
    const w = world();
    expect((await w.read()).block.reasons).toEqual([OFF_HOURS_REASON.NOT_READ]);
    expect(w.calls).toHaveLength(0);
  });
});

describe('the days', () => {
  it('count the hours outside the session, the whole day on weekends and holidays', async () => {
    const w = world();
    await w.run(30 * 60_000);
    const { block } = await w.read();
    const day = (date: string) => block.data?.days.find((entry) => entry.day === date);
    expect(block.status).toBe('ok');
    expect(block.data?.days).toHaveLength(30);
    // Ten markets of one dollar an hour: 24 hours, 7 of them open (9:00 to 16:00).
    expect(day('2026-12-28')).toMatchObject({ kind: 'trading', volumeUsd: 240, closedUsd: 170, markets: 10 });
    expect(day('2026-12-27')).toMatchObject({ kind: 'weekend', volumeUsd: 240, closedUsd: 240 });
    expect(day('2026-12-25')).toMatchObject({ kind: 'holiday', volumeUsd: 240, closedUsd: 240 });
    expect(day('2026-12-24')).toMatchObject({ kind: 'early', volumeUsd: 240, closedUsd: 200 });
  });

  it('are old after two days with no read', async () => {
    const w = world();
    await w.run(30 * 60_000);
    w.clock.now += 3 * DAY;
    expect((await w.read()).block).toMatchObject({ status: 'stale', reasons: [OFF_HOURS_REASON.STALE] });
  });
});
