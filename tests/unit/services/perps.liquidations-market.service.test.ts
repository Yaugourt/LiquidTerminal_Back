/**
 * One market's liquidations: bounded by the known markets before any key or query exists, shared through a
 * cache, one query at a time per market and two at once in all, the last copy when no slot is free.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import { LIQUIDATIONS_MARKET_TIMEOUT_MS, liquidationsMarketKey } from '../../../src/constants/perps.liquidations';
import { marketLiquidationsViewSchema, perpsMarketLiquidationsSchema } from '../../../src/contracts/perps/liquidations';
import { PerpsMarketLiquidationsService, type LiquidationsMarketDeps } from '../../../src/services/perps/perps.liquidations-market.service';
import type { MarketRows } from '../../../src/repositories/prisma/perps-liquidations.repository';
import { knownMarkets } from '../../../src/services/perps/perps.registry';
import { PAGE_AT, recordedCoins, topRows } from '../../fixtures/perps/liquidations-page-inputs';

const BTC = recordedCoins().find((c) => c.coin === 'BTC')!;
const rows = (): MarketRows => ({
  coin: BTC,
  buckets: [{ t: Math.floor(PAGE_AT / 1_800_000) * 1_800_000, longUsd: 5, shortUsd: 3, noSideUsd: 0, longCount: 1, shortCount: 1, noSideCount: 0 }],
  top: topRows().slice(0, 2),
});

interface Harness {
  service: PerpsMarketLiquidationsService;
  clock: { now: number };
  store: Map<string, string>;
  repository: { readMarket: jest.Mock };
  cache: { get: jest.Mock; set: jest.Mock };
  known: { value: ReturnType<typeof knownMarkets> | null };
}

function harness(): Harness {
  const clock = { now: PAGE_AT };
  const store = new Map<string, string>();
  const repository = { readMarket: jest.fn(async () => rows()) };
  const cache = {
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => void store.set(key, value)),
  };
  const known = { value: knownMarkets(['BTC', 'xyz:SOXL'], ['BTC', 'XYZ:SOXL', 'xyz:OLD']) as ReturnType<typeof knownMarkets> | null };
  const deps: LiquidationsMarketDeps = {
    repository,
    known: async () => known.value,
    cache: cache as unknown as LiquidationsMarketDeps['cache'],
    feed: { lastEventAt: async () => clock.now - 4_000 },
    now: () => clock.now,
  };
  return { service: new PerpsMarketLiquidationsService(deps), clock, store, repository, cache, known };
}

const bodyOf = (result: Awaited<ReturnType<PerpsMarketLiquidationsService['get']>>) => {
  if (result.kind !== 'ok') throw new Error(`expected an answer, got ${result.kind}`);
  return JSON.parse(result.answer.json).data;
};

describe('the key space is bounded', () => {
  it('refuses a market that is not known before any cache key or query exists', async () => {
    const { service, repository, cache } = harness();
    expect(await service.get('NOT-A-MARKET', '24h')).toEqual({ kind: 'unknown' });
    expect(await service.get('ZZZ', '30d')).toEqual({ kind: 'unknown' });
    expect(repository.readMarket).not.toHaveBeenCalled();
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('says it is warming while there is no list of markets at all', async () => {
    const { service, known, repository } = harness();
    known.value = null;
    expect(await service.get('BTC', '24h')).toEqual({ kind: 'warming' });
    expect(repository.readMarket).not.toHaveBeenCalled();
  });

  it('answers for a delisted market the table still holds, and for a HIP-3 ticker in any case', async () => {
    const { service, repository } = harness();
    expect((await service.get('xyz:old', '7d')).kind).toBe('ok');
    expect(repository.readMarket.mock.calls[0][0]).toEqual(['xyz:OLD']);
    expect((await service.get('XYZ:soxl', '24h')).kind).toBe('ok');
    // The query matches both spellings the table may hold, so the index on (coin, time) is used.
    expect(repository.readMarket.mock.calls[1][0]).toEqual(['xyz:SOXL', 'XYZ:SOXL']);
  });

  it('keys the cache by the market as the list spells it, so two spellings share one copy', async () => {
    const { service, repository, store } = harness();
    await service.get('xyz:soxl', '24h');
    await service.get('XYZ:SOXL', '24h');
    expect(repository.readMarket).toHaveBeenCalledTimes(1);
    expect([...store.keys()]).toEqual([liquidationsMarketKey('24h', 'xyz:SOXL')]);
  });
});

describe('reading and keeping a market', () => {
  it('reads the window up to now with the limits of the route, and keeps the copy', async () => {
    const { service, repository, store } = harness();
    const result = await service.get('BTC', '7d');
    const [coins, since, now, step, topLimit, timeout] = repository.readMarket.mock.calls[0];
    expect([coins, since.getTime(), now.getTime(), step, topLimit, timeout]).toEqual([['BTC'], PAGE_AT - 168 * 3_600_000, PAGE_AT, 60, 10, LIQUIDATIONS_MARKET_TIMEOUT_MS]);
    expect(store.size).toBe(1);
    expect(marketLiquidationsViewSchema.parse(JSON.parse([...store.values()][0]))).toMatchObject({ market: 'BTC', window: '7d', computedAt: PAGE_AT });
    const data = perpsMarketLiquidationsSchema.parse(bodyOf(result));
    expect(data).toMatchObject({ market: 'BTC', window: '7d' });
    expect(data.totals.data).toMatchObject({ events: BTC.events, volumeUsd: BTC.volumeUsd });
    expect(data.top.data!.rows).toHaveLength(2);
  });

  it('serves the copy without a query while it is younger than the window\'s TTL, and reads again after', async () => {
    const { service, repository, clock } = harness();
    await service.get('BTC', '24h');
    clock.now = PAGE_AT + 59_999;
    await service.get('BTC', '24h');
    expect(repository.readMarket).toHaveBeenCalledTimes(1);
    clock.now = PAGE_AT + 60_000;
    await service.get('BTC', '24h');
    expect(repository.readMarket).toHaveBeenCalledTimes(2);
  });

  it('keeps 7 d and 30 d for 5 minutes', async () => {
    const { service, repository, clock } = harness();
    await service.get('BTC', '30d');
    clock.now = PAGE_AT + 299_999;
    await service.get('BTC', '30d');
    expect(repository.readMarket).toHaveBeenCalledTimes(1);
    clock.now = PAGE_AT + 300_000;
    await service.get('BTC', '30d');
    expect(repository.readMarket).toHaveBeenCalledTimes(2);
  });

  it('shares one query between concurrent requests for the same market and window', async () => {
    const { service, repository } = harness();
    let release: () => void = () => undefined;
    repository.readMarket.mockImplementation(() => new Promise((resolve) => { release = () => resolve(rows()); }));
    const pending = [service.get('BTC', '24h'), service.get('btc', '24h'), service.get('BTC', '24h')];
    await new Promise((resolve) => setImmediate(resolve));
    release();
    const results = await Promise.all(pending);
    expect(results.map((r) => r.kind)).toEqual(['ok', 'ok', 'ok']);
    expect(repository.readMarket).toHaveBeenCalledTimes(1);
  });

  it('an ETag names the copy, and the answer turns stale after two TTLs', async () => {
    const { service, clock } = harness();
    const first = await service.get('BTC', '24h');
    expect(first.kind === 'ok' && first.answer.etag).toBe(`W/"perps-liquidations-market-24h-BTC-${PAGE_AT}"`);
    clock.now = PAGE_AT + 130_000;
    const stale = await service.get('BTC', '24h');
    // A new copy was read at the new time: the ETag moves with it.
    expect(stale.kind === 'ok' && stale.answer.etag).toBe(`W/"perps-liquidations-market-24h-BTC-${PAGE_AT + 130_000}"`);
  });

  it('has no event: zero events and a zero timeline, not an error', async () => {
    const { service, repository } = harness();
    repository.readMarket.mockResolvedValue({ coin: null, buckets: [], top: [] });
    const data = bodyOf(await service.get('xyz:old', '24h'));
    expect(data.totals.data).toMatchObject({ events: 0, volumeUsd: 0, avgSizeUsd: null, largestUsd: null });
    expect(data.chart.data.buckets.length).toBeGreaterThan(0);
  });
});

describe('over the limit, or failing', () => {
  /** Holds `count` queries open, on distinct markets. */
  async function holdQueries(h: Harness, markets: string[]): Promise<() => void> {
    const releases: Array<() => void> = [];
    h.repository.readMarket.mockImplementation(() => new Promise((resolve) => { releases.push(() => resolve(rows())); }));
    for (const market of markets) void h.service.get(market, '24h');
    await new Promise((resolve) => setImmediate(resolve));
    return () => releases.forEach((release) => release());
  }

  it('runs two queries at once and refuses the third market when it has no copy', async () => {
    const h = harness();
    const release = await holdQueries(h, ['BTC', 'xyz:SOXL']);
    expect(h.repository.readMarket).toHaveBeenCalledTimes(2);
    expect(await h.service.get('xyz:OLD', '24h')).toEqual({ kind: 'unavailable' });
    expect(h.repository.readMarket).toHaveBeenCalledTimes(2);
    release();
  });

  it('serves the last copy, with its age, when every slot is taken', async () => {
    const h = harness();
    await h.service.get('xyz:OLD', '24h');
    h.clock.now = PAGE_AT + 200_000;
    const release = await holdQueries(h, ['BTC', 'xyz:SOXL']);
    const result = await h.service.get('xyz:OLD', '24h');
    expect(bodyOf(result).totals).toMatchObject({ status: 'stale', readAt: PAGE_AT });
    release();
  });

  it('serves the last copy when the query fails, and refuses with none', async () => {
    const h = harness();
    h.repository.readMarket.mockRejectedValue(new Error('canceling statement due to statement timeout'));
    expect(await h.service.get('BTC', '24h')).toEqual({ kind: 'unavailable' });
    h.repository.readMarket.mockResolvedValueOnce(rows());
    await h.service.get('BTC', '24h');
    h.clock.now = PAGE_AT + 90_000;
    h.repository.readMarket.mockRejectedValue(new Error('canceling statement due to statement timeout'));
    expect(bodyOf(await h.service.get('BTC', '24h')).totals.readAt).toBe(PAGE_AT);
  });

  it('ignores a copy that does not have the expected shape', async () => {
    const h = harness();
    h.store.set(liquidationsMarketKey('24h', 'BTC'), '{"market":"BTC"}');
    expect((await h.service.get('BTC', '24h')).kind).toBe('ok');
    expect(h.repository.readMarket).toHaveBeenCalledTimes(1);
    h.store.set(liquidationsMarketKey('24h', 'xyz:SOXL'), 'not json');
    expect((await h.service.get('xyz:SOXL', '24h')).kind).toBe('ok');
  });

  it('frees its slot when a query fails, so the next request can run', async () => {
    const h = harness();
    h.repository.readMarket.mockRejectedValueOnce(new Error('boom')).mockRejectedValueOnce(new Error('boom'));
    await h.service.get('BTC', '24h');
    await h.service.get('xyz:SOXL', '24h');
    await h.service.get('xyz:OLD', '24h');
    expect(h.repository.readMarket).toHaveBeenCalledTimes(3);
  });
});
