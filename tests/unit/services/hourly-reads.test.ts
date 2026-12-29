/**
 * The two reads of the hourly record: the rule that names a cheapest hour, the blocks made of one read, the switches and
 * the bounds on reading. No database, no Redis: the repositories and the cache are fakes.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));

import type { Hip4MarketsCopy } from '../../../src/contracts/hip4/markets';
import { hip4OddsMovesSchema } from '../../../src/contracts/hip4/odds-moves';
import { spotBookHoursSchema, type SpotBookHourOfDay, type SpotBookHoursCopy } from '../../../src/contracts/spot/book-hours';
import { buildHip4Digest } from '../../../src/services/hip4/hip4.digest';
import { Hip4OddsMovesService, type Hip4OddsMovesDeps } from '../../../src/services/hip4/hip4.odds-moves.service';
import { bookVerdict, buildSpotBookHours } from '../../../src/services/spot/book-hours/spot.book-hours';
import { SpotBookHoursService, type SpotBookHoursDeps } from '../../../src/services/spot/book-hours/spot.book-hours.service';
import { manyPairs } from '../../fixtures/spot/market';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 29, 12, 20);
const THIS_HOUR = Date.UTC(2026, 11, 29, 12);

const body = <T>(answer: { json: string }, schema: { parse: (raw: unknown) => T }): T => schema.parse(JSON.parse(answer.json).data);

function fakeCache() {
  const store = new Map<string, string>();
  return { store, get: jest.fn(async (key: string) => store.get(key) ?? null), set: jest.fn(async (key: string, value: string) => void store.set(key, value)) };
}

const hourRow = (hour: number, bp: number | null, range = 1): SpotBookHourOfDay => ({ hour, bp, q1: bp === null ? null : bp - range / 2, q3: bp === null ? null : bp + range / 2 });
const dayOf = (bps: (hour: number) => number, range = 1) => Array.from({ length: 24 }, (_, hour) => hourRow(hour, bps(hour), range));

describe('the cheapest and the dearest hour', () => {
  it('are named when the gap passes the usual spread between days', () => {
    const verdict = bookVerdict(dayOf((hour) => (hour === 14 ? 2 : hour === 3 ? 6 : 4)), 40);
    expect(verdict).toEqual({ clear: true, cheapestHours: [14], cheapestBp: 2, dearestHours: [3], dearestBp: 6, gapBp: 4, spreadBp: 1, neededBp: 1 });
  });

  it('are not named when the days differ more than the hours', () => {
    expect(bookVerdict(dayOf((hour) => (hour === 14 ? 4 : 4.8), 1), 40)?.clear).toBe(false);
  });

  it('need a wider gap with few days', () => {
    // 6 / sqrt(14) = 1.6 spreads at 14 days, one spread from 36 days.
    const hours = dayOf((hour) => (hour === 14 ? 4 : 5.2), 1);
    expect(bookVerdict(hours, 14)).toMatchObject({ clear: false, neededBp: 1.6 });
    expect(bookVerdict(hours, 36)).toMatchObject({ clear: true, neededBp: 1 });
  });

  it('are never named for less than half a basis point, however still the days are', () => {
    expect(bookVerdict(dayOf((hour) => (hour === 14 ? 3 : 3.4), 0), 100)).toMatchObject({ clear: false, neededBp: 0.5 });
  });

  it('gives every hour that shares an extreme', () => {
    expect(bookVerdict(dayOf((hour) => (hour >= 13 && hour <= 15 ? 2 : 6)), 40)?.cheapestHours).toEqual([13, 14, 15]);
  });

  it('gives nothing while an hour of the day has no figure', () => {
    expect(bookVerdict(dayOf((hour) => hour).map((row) => (row.hour === 9 ? hourRow(9, null) : row)), 40)).toBeNull();
  });

  it('seldom names one in books that have no pattern', () => {
    // 24 hours of the same noisy cost, drawn 400 times for each length of record.
    let seed = 7;
    const random = (): number => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    const quantile = (sorted: number[], p: number) => {
      const at = (sorted.length - 1) * p;
      return sorted[Math.floor(at)] + (sorted[Math.ceil(at)] - sorted[Math.floor(at)]) * (at - Math.floor(at));
    };
    for (const days of [14, 21, 30, 90]) {
      let named = 0;
      for (let draw = 0; draw < 400; draw++) {
        const hours = Array.from({ length: 24 }, (_, hour) => {
          const costs = Array.from({ length: days }, () => 3 * Math.exp(0.4 * Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random()))).sort((a, b) => a - b);
          return { hour, bp: quantile(costs, 0.5), q1: quantile(costs, 0.25), q3: quantile(costs, 0.75) };
        });
        if (bookVerdict(hours, days)?.clear) named++;
      }
      expect(named / 400).toBeLessThan(0.05);
    }
  });
});

const read = (coin: string, days: number, over: Partial<SpotBookHoursCopy['pairs'][number]> = {}): SpotBookHoursCopy['pairs'][number] => ({
  coin,
  sinceMs: NOW - days * DAY,
  lastAt: NOW - 600_000,
  days,
  hours: Array.from({ length: 24 }, (_, hour) => ({ hour, costs: days, leftOut: 0, q1: 1, median: 2 + hour / 100, q3: 3 })),
  ...over,
});

describe('the cost by hour of day', () => {
  const model = manyPairs(8);
  const [first, second] = [model.pairs[0].coin, model.pairs[1].coin];

  it('gives no curve and no hour under 14 full days', () => {
    const [pair] = buildSpotBookHours({ computedAt: NOW, pairs: [read(first, 13)] }, model).pairs;
    expect(pair).toMatchObject({ days: 13, hours: [], verdict: null, since: NOW - 13 * DAY });
  });

  it('leaves an hour out, and names none, when its cost is read on too few days', () => {
    const thin = read(first, 20);
    thin.hours[5] = { hour: 5, costs: 15, leftOut: 5, q1: 1, median: 2, q3: 3 };
    const [pair] = buildSpotBookHours({ computedAt: NOW, pairs: [thin] }, model).pairs;
    expect(pair.hours[5]).toEqual({ hour: 5, bp: null, q1: null, q3: null });
    expect(pair.hours[6].bp).toBe(2.06);
    expect(pair.leftOut).toBe(5);
    expect(pair.verdict).toBeNull();
  });

  it('orders the pairs by the volume of now and drops one no longer listed', () => {
    const data = buildSpotBookHours({ computedAt: NOW, pairs: [read('@999', 20), read(second, 20), read(first, 0, { hours: [], sinceMs: null, lastAt: null })] }, model);
    expect(data.pairs.map((pair) => pair.coin)).toEqual([first, second]);
    expect(data.rules).toEqual({ orderUsd: 10_000, minDays: 14, minHoursADay: 20 });
  });
});

function spotService(over: Partial<SpotBookHoursDeps> = {}) {
  const cache = fakeCache();
  const readHoursOfDay = jest.fn(async (coins: readonly string[]) => [read(coins[0], 20)]);
  const clock = { now: NOW };
  const service = new SpotBookHoursService({ repository: { readHoursOfDay }, model: async () => manyPairs(40), cache, enabled: () => true, now: () => clock.now, ...over });
  return { service, cache, readHoursOfDay, clock };
}

describe('GET /spot/book-hours, the service', () => {
  it('reads nothing when the recorder is off', async () => {
    const { service, cache, readHoursOfDay } = spotService({ enabled: () => false });
    const answer = body(await service.get(), spotBookHoursSchema);
    expect(answer.block).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: ['SPOT_BOOK_HOURLY_OFF'], data: null });
    expect(readHoursOfDay).not.toHaveBeenCalled();
    expect(cache.get).not.toHaveBeenCalled();
  });

  it('reads the six most traded pairs over 400 days once, then serves the copy for an hour', async () => {
    const { service, readHoursOfDay, clock } = spotService();
    const answers = await Promise.all([service.get(), service.get(), service.get()]);
    expect(readHoursOfDay).toHaveBeenCalledTimes(1);
    const model = manyPairs(40);
    const coins = [...model.pairs].sort((a, b) => (b.volumeUsd ?? 0) - (a.volumeUsd ?? 0)).slice(0, 6).map((pair) => pair.coin);
    const today = Date.UTC(2026, 11, 29);
    expect(readHoursOfDay).toHaveBeenCalledWith(coins, today - 400 * DAY, today, 20);
    const answer = body(answers[0], spotBookHoursSchema);
    expect(answer.block.status).toBe('ok');
    expect(answer.block.data?.pairs.map((pair) => pair.days)).toEqual([20, 0, 0, 0, 0, 0]);
    clock.now += 59 * 60_000;
    expect((await service.get()).etag).toBe(answers[0].etag);
    expect(readHoursOfDay).toHaveBeenCalledTimes(1);
    clock.now += 2 * 60_000;
    await service.get();
    expect(readHoursOfDay).toHaveBeenCalledTimes(2);
  });

  it('says so when the table cannot be read and no copy is held, and serves the last copy when one is', async () => {
    const failing = jest.fn(async () => Promise.reject(new Error('timeout')));
    const cold = spotService({ repository: { readHoursOfDay: failing } });
    expect(body(await cold.service.get(), spotBookHoursSchema).block.reasons).toEqual(['SPOT_BOOK_HOURS_NO_READ']);

    const warm = spotService();
    await warm.service.get();
    warm.clock.now += 3 * HOUR;
    warm.readHoursOfDay.mockRejectedValue(new Error('timeout'));
    const answer = body(await warm.service.get(), spotBookHoursSchema);
    expect(answer.block).toMatchObject({ status: 'stale', reasons: ['SPOT_BOOK_HOURS_STALE'] });
    expect(answer.block.data?.pairs).toHaveLength(6);
  });

  it('needs the market list for the names', async () => {
    const { service, readHoursOfDay } = spotService({ model: async () => null });
    expect(body(await service.get(), spotBookHoursSchema).block.reasons).toEqual(['SPOT_MARKET_NO_COPY']);
    expect(readHoursOfDay).not.toHaveBeenCalled();
  });
});

const outcome = (id: number, name: string, sides = ['Yes', 'No']) => ({ id, name, description: '', sides, venue: null, feeScale: null });
const list: Hip4MarketsCopy = {
  readAt: NOW,
  source: 'hyperliquid',
  outcomes: [outcome(1, 'Home'), outcome(2, 'Draw'), outcome(3, 'Other'), outcome(4, 'Rain tomorrow'), outcome(5, 'Final', ['Lions', 'Bears'])],
  questions: [{ id: 9, name: 'Match result', description: '', fallback: 3, named: [1, 2], settledNamed: [] }],
  deployers: [],
  unreadRows: 0,
  templates: null,
};
const digest = async () => ({ copy: list, digest: buildHip4Digest({ copy: list, contexts: null }) });

const points = (from: number, mids: Array<number | null>): Array<[number, number]> => mids.flatMap((mid, i) => (mid === null ? [] : [[from + i * HOUR, mid] as [number, number]]));

function oddsService(over: Partial<Hip4OddsMovesDeps> = {}, sinceMs: number | null = THIS_HOUR - 10 * DAY) {
  const cache = fakeCache();
  const from = THIS_HOUR - 24 * HOUR;
  const readMovers = jest.fn(async ({ fromMs }: { fromMs: number }) => ({
    compared: 4,
    movers:
      fromMs === from
        ? [
            { outcomeId: 1, first: 0.4, last: 0.7, points: points(from, [0.4, null, 0.55, ...Array(21).fill(null), 0.7]) },
            { outcomeId: 3, first: 0.3, last: 0.2, points: points(from, [0.3, 0.2]) },
            { outcomeId: 5, first: 0.6, last: 0.55, points: points(from, [0.6, 0.55]) },
            { outcomeId: 4, first: 0.2, last: 0.21, points: points(from, [0.2, 0.21]) },
            { outcomeId: 2, first: 0.2, last: 0.205, points: points(from, [0.2, 0.205]) },
            { outcomeId: 77, first: 0.1, last: 0.9, points: points(from, [0.1, 0.9]) },
          ]
        : [],
  }));
  const readSpan = jest.fn(async () => ({ sinceMs, lastAt: THIS_HOUR + 10 * 60_000 }));
  const clock = { now: NOW };
  const service = new Hip4OddsMovesService({ repository: { readMovers, readSpan }, digest, cache, enabled: () => true, now: () => clock.now, ...over });
  return { service, cache, readMovers, readSpan, clock };
}

describe('GET /hip4/odds-moves, the service', () => {
  it('reads nothing when the recorder is off', async () => {
    const { service, readMovers, readSpan } = oddsService({ enabled: () => false });
    expect(body(await service.get(), hip4OddsMovesSchema).block).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: ['HIP4_MID_HOURLY_OFF'], data: null });
    expect(readMovers).not.toHaveBeenCalled();
    expect(readSpan).not.toHaveBeenCalled();
  });

  it('asks only the open outcomes, over each window, once for ten minutes', async () => {
    const { service, readMovers, clock } = oddsService();
    await Promise.all([service.get(), service.get()]);
    expect(readMovers).toHaveBeenCalledTimes(2);
    expect(readMovers).toHaveBeenNthCalledWith(1, { outcomeIds: [1, 2, 3, 4, 5], fromMs: THIS_HOUR - 24 * HOUR, toMs: THIS_HOUR, startByMs: THIS_HOUR - 21 * HOUR, seenSinceMs: THIS_HOUR - HOUR, limit: 6 });
    expect(readMovers).toHaveBeenNthCalledWith(2, { outcomeIds: [1, 2, 3, 4, 5], fromMs: THIS_HOUR - 168 * HOUR, toMs: THIS_HOUR, startByMs: THIS_HOUR - 144 * HOUR, seenSinceMs: THIS_HOUR - HOUR, limit: 6 });
    clock.now += 9 * 60_000;
    await service.get();
    expect(readMovers).toHaveBeenCalledTimes(2);
    clock.now += 2 * 60_000;
    await service.get();
    expect(readMovers).toHaveBeenCalledTimes(4);
  });

  it('names the lines from the market list, keeps the holes, and drops a move under one point', async () => {
    const { service } = oddsService();
    const data = body(await service.get(), hip4OddsMovesSchema).block.data!;
    const day = data.windows['24h'];
    expect(day.ready).toBe(true);
    expect(day.lines.map((line) => [line.outcomeId, line.name, line.title, line.side])).toEqual([
      [1, 'Home', 'Match result', null],
      [3, 'Other', 'Match result', null],
      [5, null, 'Final', 'Lions'],
      [4, null, 'Rain tomorrow', null],
    ]);
    expect(day.lines[0].values).toHaveLength(25);
    expect(day.lines[0].values.slice(0, 4)).toEqual([0.4, null, 0.55, null]);
    expect(day.lines[0].values[24]).toBe(0.7);
    expect([day.from, day.to]).toEqual([THIS_HOUR - 24 * HOUR, THIS_HOUR]);
  });

  it('does not read a window the record is not old enough for', async () => {
    const { service, readMovers } = oddsService({}, THIS_HOUR - 30 * HOUR);
    const data = body(await service.get(), hip4OddsMovesSchema).block.data!;
    expect(readMovers).toHaveBeenCalledTimes(1);
    expect(data.windows['7d']).toMatchObject({ ready: false, lines: [], compared: 0 });
    expect(data.windows['24h'].ready).toBe(true);
  });

  it('holds nothing to show for an empty record', async () => {
    const { service, readMovers } = oddsService({ repository: { readSpan: jest.fn(async () => ({ sinceMs: null, lastAt: null })), readMovers: jest.fn() } });
    const answer = body(await service.get(), hip4OddsMovesSchema);
    expect(answer.block).toMatchObject({ status: 'ok', readAt: null });
    expect(answer.block.data?.since).toBeNull();
    expect(answer.block.data?.windows['24h']).toMatchObject({ ready: false, lines: [] });
    expect(readMovers).not.toHaveBeenCalled();
  });

  it('is stale once the record stops, and says when the list or the table cannot be read', async () => {
    const late = oddsService();
    late.clock.now = THIS_HOUR + 3 * HOUR;
    expect(body(await late.service.get(), hip4OddsMovesSchema).block).toMatchObject({ status: 'stale', reasons: ['HIP4_ODDS_STALE'] });
    const noList = oddsService({ digest: async () => ({ copy: null, digest: null }) });
    expect(body(await noList.service.get(), hip4OddsMovesSchema).block.reasons).toEqual(['HIP4_MARKETS_NO_COPY']);
    const noTable = oddsService({ repository: { readSpan: jest.fn(async () => Promise.reject(new Error('down'))), readMovers: jest.fn() } });
    expect(body(await noTable.service.get(), hip4OddsMovesSchema).block.reasons).toEqual(['HIP4_ODDS_NO_READ']);
  });
});
