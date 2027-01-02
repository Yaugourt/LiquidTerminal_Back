/**
 * The upstream calls of one tick of the aggregate positioning loop, pinned down: their number, their order and
 * the cadence of the next tick. The loop is paid for (one HypeDexer /info call a wallet a minute), so nothing
 * that is derived from its states may add, remove or reorder one. This file was written against the loop before
 * the positioning page (it passed there unchanged) and must keep passing as the loop grows new copies.
 *
 * "Upstream call" here means every request that leaves the process: the HTTP requests of the fan-out (HypeDexer's
 * /info, or Hyperliquid's /info as the fallback) and the two reads of the top-trader lists the cohort is made of.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const redisSet = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: jest.fn(async () => null),
    set: (...args: unknown[]) => redisSet(...args),
    publish: jest.fn(async () => undefined),
  },
}));
jest.mock('../../../src/core/prisma.historical.service', () => ({
  prismaHistorical: {
    positioningSnapshot: { upsert: jest.fn(async () => undefined), update: jest.fn(async () => undefined) },
    $executeRaw: jest.fn(async () => 0),
  },
}));
jest.mock('../../../src/utils/distributedLock', () => ({
  withDistributedLock: async (_key: string, _ttl: number, fn: () => Promise<void>) => {
    await fn();
    return true;
  },
}));

const topTraderCalls: Array<{ sort?: string; limit?: number }> = [];
/** The two lists the cohort is made of: 50 by volume, 50 by result, 10 addresses on both (some in capital letters). */
const addr = (i: number): string => `0x${i.toString(16).padStart(40, '0')}`;
const BY_VOLUME = Array.from({ length: 50 }, (_, i) => addr(i + 1));
const BY_PNL = [...BY_VOLUME.slice(40).map((a) => a.toUpperCase().replace('0X', '0x')), ...Array.from({ length: 40 }, (_, i) => addr(i + 100))];
jest.mock('../../../src/services/toptraders/toptraders.service', () => ({
  TopTradersService: {
    getInstance: () => ({
      getTopTraders: async (params: { sort?: string; limit?: number }) => {
        topTraderCalls.push(params);
        const users = params.sort === 'volume' ? BY_VOLUME : BY_PNL;
        return { data: users.map((user) => ({ user, tradeCount: 3, totalVolume: 1_000, winRate: 0.5, totalPnl: 10 })) };
      },
    }),
  },
}));

import { CircuitBreakerService } from '../../../src/core/circuit.breaker.service';
import { HypeDexerInfoClient, resetInfoPacing, resetInfoProxyOutages } from '../../../src/clients/hypedexer/rest/info/info.client';
import { AggregatePositioningClient } from '../../../src/clients/hyperliquid/positioning/aggregate-positioning.client';

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const state = {
  marginSummary: { accountValue: '1000', totalNtlPos: '300' },
  assetPositions: [
    { position: { coin: 'BTC', szi: '1', positionValue: '100' } },
    { position: { coin: 'ETH', szi: '-2', positionValue: '200' } },
  ],
};

const onHyperliquid = (url: unknown): boolean => String(url).includes('hyperliquid.xyz');

/** What an upstream call is called in the log: its kind and the wallet it asks about. */
const logOf = (fetchMock: jest.Mock): string[] =>
  fetchMock.mock.calls.map(([url, init]) => {
    const body = JSON.parse(String((init as { body?: string }).body)) as { type: string; user: string };
    return `${onHyperliquid(url) ? 'hyperliquid' : 'hypedexer'}:${body.type}:${body.user}`;
  });

/** The cohort the loop must read: the volume list first, then the result list, once per address (any case), at most 80. */
const EXPECTED_COHORT = (() => {
  const seen = new Set<string>();
  for (const user of [...BY_VOLUME, ...BY_PNL]) {
    seen.add(user.toLowerCase());
    if (seen.size >= 80) break;
  }
  return [...seen];
})();

/** The private parts of the loop this file drives. */
interface LoopInternals {
  updatePositioning(): Promise<void>;
  tick(): Promise<void>;
  pollingStopped: boolean;
  consecutiveFailures: number;
}

describe('one tick of the aggregate positioning loop', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;
  const client = (): LoopInternals => AggregatePositioningClient.getInstance() as unknown as LoopInternals;

  beforeEach(() => {
    redisSet.mockClear();
    topTraderCalls.length = 0;
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    (CircuitBreakerService as unknown as { instances: Map<string, unknown> }).instances.delete('hypedexer-info');
    (HypeDexerInfoClient.getInstance() as unknown as { circuitBreaker: unknown }).circuitBreaker = CircuitBreakerService.getInstance('hypedexer-info');
    resetInfoProxyOutages();
    resetInfoPacing(0);
  });

  afterAll(() => {
    global.fetch = realFetch;
  });

  it('reads the two top-trader lists once each, then one clearinghouseState a wallet through HypeDexer, in cohort order', async () => {
    fetchMock.mockImplementation(async () => json(200, state));
    await client().updatePositioning();

    expect(EXPECTED_COHORT).toHaveLength(80);
    expect(topTraderCalls).toEqual([
      { sort: 'volume', limit: 50 },
      { sort: 'pnl_pos', limit: 50 },
    ]);
    expect(logOf(fetchMock)).toEqual(EXPECTED_COHORT.map((user) => `hypedexer:clearinghouseState:${user}`));
  });

  it('with the proxy down, tries HypeDexer until its breaker opens (8 calls), then reads every wallet from Hyperliquid, in cohort order', async () => {
    fetchMock.mockImplementation(async (url: string) => (onHyperliquid(url) ? json(200, state) : json(502, null)));
    await client().updatePositioning();

    expect(topTraderCalls).toHaveLength(2);
    const log = logOf(fetchMock);
    expect(log.filter((line) => line.startsWith('hyperliquid:'))).toEqual(EXPECTED_COHORT.map((user) => `hyperliquid:clearinghouseState:${user}`));
    expect(log.filter((line) => line.startsWith('hypedexer:'))).toHaveLength(8);
    expect(log).toHaveLength(EXPECTED_COHORT.length + 8);
  });

  it('writes the live aggregate copy for 120 s and its cohort size, as before', async () => {
    fetchMock.mockImplementation(async () => json(200, state));
    await client().updatePositioning();

    const written = redisSet.mock.calls.filter(([key]) => key === 'positioning:aggregate');
    expect(written).toHaveLength(1);
    expect(written[0][2]).toBe(120);
    expect(JSON.parse(String(written[0][1]))).toMatchObject({
      tradersScanned: 80,
      cohortSize: 80,
      totals: { longNotional: 8_000, shortNotional: 16_000 },
    });
  });

  it('plans the next tick 60 s after a good one, and 2, 4, 8 ... times that after failures, never past 10 times', async () => {
    // The delay of a tick is the last timer of 60 s or more it starts (the breakers and retries start timers of their own).
    const planned: number[] = [];
    let current: number[] = [];
    const realSetTimeout = global.setTimeout;
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (typeof ms === 'number' && ms >= 60_000) {
        current.push(ms);
        return { unref: () => undefined } as unknown as NodeJS.Timeout;
      }
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout);
    try {
      const loop = client();
      loop.pollingStopped = false;
      loop.consecutiveFailures = 0;
      const tickOnce = async (): Promise<void> => {
        current = [];
        await loop.tick();
        planned.push(current[current.length - 1]);
      };
      fetchMock.mockImplementation(async () => json(200, state));
      await tickOnce();
      // Every wallet fails on both routes: the cycle throws, the delay doubles each time.
      fetchMock.mockImplementation(async () => json(500, null));
      for (let i = 0; i < 6; i++) await tickOnce();
      loop.pollingStopped = true;
      loop.consecutiveFailures = 0;
    } finally {
      spy.mockRestore();
    }
    expect(planned).toEqual([60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000]);
  });
});
