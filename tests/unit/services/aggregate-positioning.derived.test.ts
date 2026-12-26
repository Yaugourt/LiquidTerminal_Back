/**
 * What the positioning loop derives from a tick (the 24 h copy, the members, the hour's cohort and coin rows), and
 * what it must never do because of it: change an upstream call, or lose what it already delivers. The Redis and
 * the tables are fakes that record, and can be made to throw.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const events: string[] = [];
const store = new Map<string, string>();
const redisFail = { keys: new Set<string>() };
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string, ttl: number) => {
      events.push(`redis:${key}:${ttl}`);
      if (redisFail.keys.has(key)) throw new Error(`redis refused ${key}`);
      store.set(key, value);
    }),
    publish: jest.fn(async () => {
      events.push('redis:publish');
    }),
  },
}));

const tableFail = { on: false };
const rawCalls: Array<{ sql: string; values: unknown[] }> = [];
jest.mock('../../../src/core/prisma.historical.service', () => ({
  prismaHistorical: {
    positioningSnapshot: {
      upsert: jest.fn(async () => {
        events.push('table:snapshot-upsert');
      }),
    },
    $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?').replace(/\s+/g, ' ').trim();
      events.push(`table:${sql.startsWith('UPDATE') ? 'cohort' : 'coin-hour'}`);
      rawCalls.push({ sql, values });
      if (tableFail.on) throw new Error('the table is gone');
      return 1;
    }),
  },
  prismaHistoricalPages: {},
}));
jest.mock('../../../src/utils/distributedLock', () => ({
  withDistributedLock: async (_key: string, _ttl: number, fn: () => Promise<void>) => {
    await fn();
    return true;
  },
}));

const topTraderCalls: Array<{ sort?: string; limit?: number }> = [];
const mockTopTraders = { volume: [] as unknown[], result: [] as unknown[] };
jest.mock('../../../src/services/toptraders/toptraders.service', () => ({
  TopTradersService: {
    getInstance: () => ({
      getTopTraders: async (params: { sort?: string; limit?: number }) => {
        topTraderCalls.push(params);
        return { data: params.sort === 'volume' ? mockTopTraders.volume : mockTopTraders.result };
      },
    }),
  },
}));

import { CircuitBreakerService } from '../../../src/core/circuit.breaker.service';
import { HypeDexerInfoClient, resetInfoPacing, resetInfoProxyOutages } from '../../../src/clients/hypedexer/rest/info/info.client';
import { AggregatePositioningClient } from '../../../src/clients/hyperliquid/positioning/aggregate-positioning.client';
import { POSITIONING_LAST_KEY, POSITIONING_MEMBERS_KEY } from '../../../src/constants/perps.positioning';
import { aggregateCopySchema, membersCopySchema } from '../../../src/contracts/perps/positioning';
import { POSITIONING_POSITIONS_KEY } from '../../../src/constants/traders.exposure';
import { positionsCopySchema } from '../../../src/contracts/traders/exposure';
import { hyperliquidWeightMeter } from '../../../src/utils/hyperliquid-weight-meter';
import { PositioningError } from '../../../src/types/positioning.types';
import { address, trader } from '../../fixtures/perps/positioning-inputs';

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Wallets 1-5 hold BTC and ETH, wallet 6 holds a coin of its own, wallet 7 holds nothing. */
const STATES: Record<string, unknown> = {};
const WALLETS = Array.from({ length: 7 }, (_, i) => address(i + 1));
WALLETS.forEach((wallet, i) => {
  STATES[wallet] =
    i < 5
      ? { marginSummary: { accountValue: '1000' }, assetPositions: [{ position: { coin: 'BTC', szi: '1', positionValue: String(100 + i), leverage: { type: 'cross', value: 5 }, liquidationPx: i === 0 ? '0.0' : null } }, { position: { coin: 'ETH', szi: i % 2 ? '-1' : '1', positionValue: '50' } }] }
      : i === 5
        ? { marginSummary: { accountValue: '500' }, assetPositions: [{ position: { coin: 'SOL', szi: '-3', positionValue: '30' } }] }
        : { marginSummary: { accountValue: '10' }, assetPositions: [] };
});

interface LoopInternals {
  updatePositioning(): Promise<void>;
  tick(): Promise<void>;
  lastDbWriteSlot: number | null;
}

const NOON = Date.UTC(2026, 11, 7, 12, 17, 31);
const FAKE_ONLY_DATE = ['setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'nextTick', 'queueMicrotask', 'performance', 'hrtime'] as const;

describe('what the positioning loop derives from a tick', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;
  const loop = (): LoopInternals => AggregatePositioningClient.getInstance() as unknown as LoopInternals;
  const callLog = (): string[] => fetchMock.mock.calls.map(([, init]) => `${(JSON.parse(String((init as { body?: string }).body)) as { user: string }).user}`);

  beforeEach(() => {
    events.length = 0;
    rawCalls.length = 0;
    store.clear();
    redisFail.keys.clear();
    tableFail.on = false;
    loop().lastDbWriteSlot = null;
    topTraderCalls.length = 0;
    delete process.env.PERPS_POSITIONING_ENABLED;
    mockTopTraders.volume = [trader(WALLETS[0].toUpperCase().replace('0X', '0x'), { totalVolume: 9_000, totalPnl: -5, winRate: 0.4, tradeCount: 12 }), trader(WALLETS[1]), trader(WALLETS[2])];
    mockTopTraders.result = [trader(WALLETS[1], { totalPnl: 77 }), trader(WALLETS[3]), trader(WALLETS[4]), trader(WALLETS[5]), trader(WALLETS[6])];
    fetchMock = jest.fn(async (_url: string, init: { body: string }) => json(200, STATES[(JSON.parse(init.body) as { user: string }).user]));
    global.fetch = fetchMock as unknown as typeof fetch;
    (CircuitBreakerService as unknown as { instances: Map<string, unknown> }).instances.delete('hypedexer-info');
    (HypeDexerInfoClient.getInstance() as unknown as { circuitBreaker: unknown }).circuitBreaker = CircuitBreakerService.getInstance('hypedexer-info');
    resetInfoProxyOutages();
    resetInfoPacing(0);
    jest.useFakeTimers({ now: NOON, doNotFake: [...FAKE_ONLY_DATE] });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  afterAll(() => {
    global.fetch = realFetch;
    delete process.env.PERPS_POSITIONING_ENABLED;
  });

  it('asks the same upstream calls, in the same order, with the derived copies on and off', async () => {
    await loop().updatePositioning();
    const withCopies = { wallets: callLog(), lists: [...topTraderCalls] };
    fetchMock.mockClear();
    topTraderCalls.length = 0;
    process.env.PERPS_POSITIONING_ENABLED = 'false';
    await loop().updatePositioning();
    expect({ wallets: callLog(), lists: topTraderCalls }).toEqual(withCopies);
    expect(withCopies.wallets).toEqual(WALLETS);
    expect(withCopies.lists).toEqual([{ sort: 'volume', limit: 50 }, { sort: 'pnl_pos', limit: 50 }]);
    // Nothing else leaves the process: the derived writes are Redis and the table.
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it('writes the loop outputs first, then the 24 h copy, the members, the hour cohort and the hour coin rows', async () => {
    await loop().updatePositioning();
    expect(events).toEqual([
      'redis:positioning:aggregate:120',
      'redis:publish',
      'table:snapshot-upsert',
      `redis:${POSITIONING_LAST_KEY}:86400`,
      `redis:${POSITIONING_MEMBERS_KEY}:86400`,
      `redis:${POSITIONING_POSITIONS_KEY}:86400`,
      'table:cohort',
      'table:coin-hour',
    ]);
  });

  it('keeps a positions copy of the same tick: every member read, the positions it holds, a liquidation price only when given', async () => {
    await loop().updatePositioning();
    const aggregate = aggregateCopySchema.parse(JSON.parse(String(store.get(POSITIONING_LAST_KEY))));
    const copy = positionsCopySchema.parse(JSON.parse(String(store.get(POSITIONING_POSITIONS_KEY))));
    expect(copy.readAt).toBe(Date.parse(aggregate.updatedAt));
    expect(copy.cohortSize).toBe(7);
    expect(copy.rows.map((row) => row.address).sort()).toEqual([...WALLETS].sort());
    expect(copy.rows.find((row) => row.address === WALLETS[6])?.positions).toEqual([]);
    // Only the BTC positions carry a leverage in these states; a zero or absent liquidation price is null, never 0.
    const held = copy.rows.flatMap((r) => r.positions);
    expect(held).toHaveLength(5);
    for (const row of held) expect(row).toMatchObject({ coin: 'BTC', side: 'long', leverage: { type: 'cross', value: 5 }, liquidationPx: null });
  });

  it('Redis refuses the positions copy: the tick still ends and the table writes still run', async () => {
    redisFail.keys.add(POSITIONING_POSITIONS_KEY);
    await expect(loop().updatePositioning()).resolves.toBeUndefined();
    expect(store.has(POSITIONING_MEMBERS_KEY)).toBe(true);
    expect(events).toContain('table:cohort');
    expect(events).toContain('table:coin-hour');
  });

  it('keeps the 24 h copy equal to the 120 s copy, and a members copy with the reasons and the figures of the lists', async () => {
    await loop().updatePositioning();
    expect(store.get(POSITIONING_LAST_KEY)).toBe(store.get('positioning:aggregate'));
    const aggregate = aggregateCopySchema.parse(JSON.parse(String(store.get(POSITIONING_LAST_KEY))));
    expect(aggregate.cohortSize).toBe(7);
    const members = membersCopySchema.parse(JSON.parse(String(store.get(POSITIONING_MEMBERS_KEY))));
    expect(members.readAt).toBe(Date.parse(aggregate.updatedAt));
    expect(members.cohortSize).toBe(7);
    expect(members.rows.map((row) => row.address).sort()).toEqual([...WALLETS].sort());
    const byAddress = new Map(members.rows.map((row) => [row.address, row]));
    // wallet 1: capital letters in the list, lower case in the copy; on the volume list only
    expect(byAddress.get(WALLETS[0])).toMatchObject({ pickedBy: 'volume', volume24hUsd: 9_000, pnl24hUsd: -5, winRate24h: 0.4, trades24h: 12, positions: 2, accountValueUsd: 1000 });
    expect(byAddress.get(WALLETS[1])?.pickedBy).toBe('both');
    expect(byAddress.get(WALLETS[3])?.pickedBy).toBe('result');
    expect(byAddress.get(WALLETS[6])).toMatchObject({ positions: 0, grossNotional: 0, topCoins: [] });
    // largest exposure first
    expect(members.rows.map((row) => row.grossNotional)).toEqual([...members.rows.map((row) => row.grossNotional)].sort((a, b) => b - a));
  });

  it('stores the cohort on the hour row, and the coins with three wallets or more on the hour coin rows', async () => {
    await loop().updatePositioning();
    const hour = '2026-12-07T12:00:00.000Z';
    const cohort = rawCalls.find((call) => call.sql.startsWith('UPDATE positioning_snapshots'));
    expect(cohort?.values).toEqual([JSON.stringify(WALLETS), hour]);
    const coinHour = rawCalls.find((call) => call.sql.includes('positioning_coin_hourly'));
    // $1..$6 are the six arrays (coin, long, short, long count, short count, wallets), then the hour twice.
    const [coins, longs, shorts, longCounts, shortCounts, traderCounts] = coinHour?.values as [string[], string[], string[], number[], number[], number[]];
    expect(coins.sort()).toEqual(['BTC', 'ETH']);
    expect(coins).not.toContain('SOL');
    expect(traderCounts).toEqual([5, 5]);
    expect(longs).toHaveLength(2);
    expect(shorts).toHaveLength(2);
    expect(longCounts.concat(shortCounts).reduce((a, b) => a + b, 0)).toBe(10);
    expect(coinHour?.values.slice(6)).toEqual([hour, hour]);
  });

  it('writes the same hour again on a later reading of the hour, so the later one replaces the earlier', async () => {
    await loop().updatePositioning();
    jest.setSystemTime(NOON + 40 * 60_000);
    fetchMock.mockClear();
    await loop().updatePositioning();
    const hours = rawCalls.filter((call) => call.sql.includes('positioning_coin_hourly')).map((call) => call.values[6]);
    expect(hours).toEqual(['2026-12-07T12:00:00.000Z', '2026-12-07T12:00:00.000Z']);
    jest.setSystemTime(NOON + 45 * 60_000);
    await loop().updatePositioning();
    jest.setSystemTime(NOON + 61 * 60_000);
    await loop().updatePositioning();
    const last = rawCalls.filter((call) => call.sql.includes('positioning_coin_hourly')).map((call) => call.values[6]);
    expect(last[last.length - 1]).toBe('2026-12-07T13:00:00.000Z');
  });

  describe('the two database writes are throttled, the two Redis copies are not', () => {
    const HOUR = Date.UTC(2026, 11, 7, 13, 0, 0);
    const tickAt = async (ms: number): Promise<void> => {
      jest.setSystemTime(ms);
      await loop().updatePositioning();
    };
    const dbWrites = (): string[] => events.filter((event) => event === 'table:cohort' || event === 'table:coin-hour');

    it('ticks at minutes 0, 1, 2, 4, 5 and 6 of an hour write the rows at minutes 0 and 5 only', async () => {
      const written: number[] = [];
      for (const minute of [0, 1, 2, 4, 5, 6]) {
        const before = dbWrites().length;
        await tickAt(HOUR + minute * 60_000 + 10_000);
        if (dbWrites().length > before) written.push(minute);
        expect(dbWrites().length - before).toBe(written[written.length - 1] === minute ? 2 : 0);
      }
      expect(written).toEqual([0, 5]);
      expect(dbWrites()).toEqual(['table:cohort', 'table:coin-hour', 'table:cohort', 'table:coin-hour']);
    });

    it('writes the 24 h copy and the members on every tick, and the live copy, the publish and the hourly row too', async () => {
      for (const minute of [0, 1, 2, 4, 5, 6]) await tickAt(HOUR + minute * 60_000 + 10_000);
      const count = (name: string): number => events.filter((event) => event.startsWith(name)).length;
      expect(count(`redis:${POSITIONING_LAST_KEY}:`)).toBe(6);
      expect(count(`redis:${POSITIONING_MEMBERS_KEY}:`)).toBe(6);
      expect(count('redis:positioning:aggregate:120')).toBe(6);
      expect(count('table:snapshot-upsert')).toBe(6);
      expect(dbWrites()).toHaveLength(4);
    });

    it('writes at the first tick of a new hour even when less than 5 minutes passed since the last write', async () => {
      await tickAt(HOUR - 4 * 60_000);
      expect(dbWrites()).toHaveLength(2);
      await tickAt(HOUR - 3 * 60_000);
      expect(dbWrites()).toHaveLength(2);
      await tickAt(HOUR + 5_000);
      expect(dbWrites()).toHaveLength(4);
      const coinHours = rawCalls.filter((call) => call.sql.includes('positioning_coin_hourly')).map((call) => call.values[6]);
      expect(coinHours).toEqual(['2026-12-07T12:00:00.000Z', '2026-12-07T13:00:00.000Z']);
    });

    it('does not mark the slot as written when a write fails: the next tick tries both again, then waits for the next slot', async () => {
      tableFail.on = true;
      await tickAt(HOUR + 10_000);
      expect(dbWrites()).toEqual(['table:cohort', 'table:coin-hour']);
      tableFail.on = false;
      await tickAt(HOUR + 70_000);
      expect(dbWrites()).toHaveLength(4);
      await tickAt(HOUR + 130_000);
      expect(dbWrites()).toHaveLength(4);
      await tickAt(HOUR + 5 * 60_000 + 10_000);
      expect(dbWrites()).toHaveLength(6);
    });

    it('keeps trying at every tick while the table keeps failing, and never fails the tick', async () => {
      tableFail.on = true;
      for (const minute of [0, 1, 2]) await expect(tickAt(HOUR + minute * 60_000 + 10_000)).resolves.toBeUndefined();
      expect(dbWrites()).toHaveLength(6);
    });
  });

  it('with the switch off writes the 24 h copy only: no members, no cohort, no coin rows', async () => {
    process.env.PERPS_POSITIONING_ENABLED = 'false';
    await loop().updatePositioning();
    expect(events).toEqual(['redis:positioning:aggregate:120', 'redis:publish', 'table:snapshot-upsert', `redis:${POSITIONING_LAST_KEY}:86400`]);
    expect(rawCalls).toHaveLength(0);
  });

  describe('a failing new write never costs the loop what it already delivers', () => {
    it('Redis refuses the 24 h copy: the tick still ends, the live copy and the hourly row are written, the rest is still tried', async () => {
      redisFail.keys.add(POSITIONING_LAST_KEY);
      await expect(loop().updatePositioning()).resolves.toBeUndefined();
      expect(store.has('positioning:aggregate')).toBe(true);
      expect(events).toContain('table:snapshot-upsert');
      expect(store.has(POSITIONING_MEMBERS_KEY)).toBe(true);
      expect(events).toContain('table:cohort');
      expect(events).toContain('table:coin-hour');
    });

    it('Redis refuses the members: the tick still ends and the table writes still run', async () => {
      redisFail.keys.add(POSITIONING_MEMBERS_KEY);
      await expect(loop().updatePositioning()).resolves.toBeUndefined();
      expect(store.has('positioning:aggregate')).toBe(true);
      expect(store.has(POSITIONING_LAST_KEY)).toBe(true);
      expect(events).toContain('table:cohort');
      expect(events).toContain('table:coin-hour');
    });

    it('the table refuses both new statements: the tick still ends, the copies and the hourly row are there', async () => {
      tableFail.on = true;
      await expect(loop().updatePositioning()).resolves.toBeUndefined();
      expect(store.has('positioning:aggregate')).toBe(true);
      expect(store.has(POSITIONING_LAST_KEY)).toBe(true);
      expect(store.has(POSITIONING_MEMBERS_KEY)).toBe(true);
      expect(events).toContain('table:snapshot-upsert');
      expect(events.filter((event) => event.startsWith('table:') && event !== 'table:snapshot-upsert')).toEqual(['table:cohort', 'table:coin-hour']);
    });

    it('does not turn a good tick into a failure: the loop plans the next tick as after a good one', async () => {
      tableFail.on = true;
      redisFail.keys.add(POSITIONING_LAST_KEY).add(POSITIONING_MEMBERS_KEY);
      const failures = loop() as unknown as { consecutiveFailures: number; pollingStopped: boolean };
      failures.pollingStopped = false;
      failures.consecutiveFailures = 0;
      const spy = jest.spyOn(global, 'setTimeout').mockImplementation((() => ({ unref: () => undefined })) as unknown as typeof setTimeout);
      try {
        await loop().tick();
      } finally {
        spy.mockRestore();
        failures.pollingStopped = true;
      }
      expect(failures.consecutiveFailures).toBe(0);
    });
  });

  describe('the Hyperliquid fallback and the minute\'s weight', () => {
    const proxyDown = (): void => {
      fetchMock.mockImplementation(async (url: string, init: { body: string }) =>
        String(url).includes('hyperliquid.xyz') ? json(200, STATES[(JSON.parse(init.body) as { user: string }).user]) : json(502, null)
      );
    };
    const spend = (weight: number): void => {
      hyperliquidWeightMeter.reset();
      for (let spent = 0; spent < weight; spent += 20) hyperliquidWeightMeter.record('candleSnapshot');
    };
    const onHyperliquid = (): number => fetchMock.mock.calls.filter(([url]) => String(url).includes('hyperliquid.xyz')).length;
    afterEach(() => hyperliquidWeightMeter.reset());

    it('reads every wallet from Hyperliquid while the minute stays under 800 (each read counts 2 itself)', async () => {
      proxyDown();
      spend(780);
      expect(hyperliquidWeightMeter.runningWeight()).toBe(780);
      await loop().updatePositioning();
      expect(onHyperliquid()).toBe(7);
      expect(events).toContain(`redis:${POSITIONING_LAST_KEY}:86400`);
    });

    it('skips the whole cycle, with no Hyperliquid call and nothing written, once the minute is over 800', async () => {
      proxyDown();
      spend(820);
      await loop().updatePositioning();
      expect(onHyperliquid()).toBe(0);
      expect(events).toEqual([]);
      expect(rawCalls).toHaveLength(0);
    });

    it('does not touch the proxy path: with HypeDexer up the weight is not looked at', async () => {
      spend(1_100);
      await loop().updatePositioning();
      expect(onHyperliquid()).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(7);
      expect(events).toContain(`redis:${POSITIONING_LAST_KEY}:86400`);
    });
  });

  describe('a request never builds a snapshot', () => {
    it('with no copy at all, answers "not available yet" (503) and makes no upstream call and no read of the lists', async () => {
      const error = await AggregatePositioningClient.getInstance().getPositioning().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PositioningError);
      expect(error).toMatchObject({ statusCode: 503, code: 'POSITIONING_WARMING' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(topTraderCalls).toHaveLength(0);
      expect(events.filter((event) => event.startsWith('table:'))).toEqual([]);
    });

    it('serves the live copy while it lives', async () => {
      await loop().updatePositioning();
      fetchMock.mockClear();
      const answer = await AggregatePositioningClient.getInstance().getPositioning();
      expect(answer.cohortSize).toBe(7);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('serves the 24 h copy once the 120 s copy has expired, still without any upstream call', async () => {
      await loop().updatePositioning();
      store.delete('positioning:aggregate');
      fetchMock.mockClear();
      topTraderCalls.length = 0;
      const answer = await AggregatePositioningClient.getInstance().getPositioning();
      expect(answer.cohortSize).toBe(7);
      expect(answer.updatedAt).toBe(new Date(NOON).toISOString());
      expect(fetchMock).not.toHaveBeenCalled();
      expect(topTraderCalls).toHaveLength(0);
    });
  });
});
