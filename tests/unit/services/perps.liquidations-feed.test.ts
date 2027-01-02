/**
 * A recording that stopped is never shown as a calm market: the Overview, the Liquidations tab and the
 * page of one market, each with a fresh table, a late one, an empty one and a quiet market in a fresh one.
 * Lateness is judged on the latest event of the whole table, never of the market or window asked.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({ HistoricalStatsService: {} }));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({ HistoricalChartService: {} }));

import { LIQUIDATIONS_FEED_LATE_AFTER_MS, LIQUIDATIONS_FEED_MEMO_MS } from '../../../src/constants/perps.liquidations';
import { perpsOverviewSchema } from '../../../src/contracts/perps/overview';
import { PerpsLiquidationsReader } from '../../../src/services/perps/perps.liquidations';
import { PerpsLiquidationsFeedReader } from '../../../src/services/perps/perps.liquidations-feed.reader';
import { PerpsMarketLiquidationsService } from '../../../src/services/perps/perps.liquidations-market.service';
import { buildLiquidations } from '../../../src/services/perps/perps.liquidations-page';
import { buildOverview } from '../../../src/services/perps/perps.overview';
import { knownMarkets } from '../../../src/services/perps/perps.registry';
import { STATS_AT, chartResult, statsResult } from '../../fixtures/perps/liquidations-inputs';
import { PAGE_AT, pageView } from '../../fixtures/perps/liquidations-page-inputs';

const LATE = 'LIQUIDATIONS_FEED_LATE';
const EMPTY = 'LIQUIDATIONS_NO_EVENTS';
const DAY_MS = 86_400_000;

const QUIET_STATS = { totalVolume_USD: 0, liquidationsCount: 0, longCount: 0, shortCount: 0, longVolume_USD: 0, shortVolume_USD: 0, topCoin: 'N/A', topCoinVolume_USD: 0, avgSize_USD: 0, maxLiq_USD: 0 };

async function overviewWith(lastEventAt: number | null, stats: Parameters<typeof statsResult>[0] = {}) {
  const now = STATS_AT + 5_000;
  const reader = new PerpsLiquidationsReader({
    getStats: async () => statsResult(stats),
    getChart: async () => chartResult(),
    getLastEventAt: async () => lastEventAt,
    now: () => now,
  });
  return perpsOverviewSchema.parse(buildOverview(null, await reader.read(), now));
}

describe('the Overview', () => {
  it('is ok on a fresh table', async () => {
    const overview = await overviewWith(STATS_AT - 60_000);
    expect(overview.liquidations).toMatchObject({ status: 'ok', reasons: [] });
    expect(overview.liquidations.data?.lastEventAt).toBe(STATS_AT - 60_000);
  });

  it('is stale once the latest event is over 15 minutes old, the figures kept', async () => {
    const overview = await overviewWith(STATS_AT + 5_000 - LIQUIDATIONS_FEED_LATE_AFTER_MS - 1);
    expect(overview.liquidations).toMatchObject({ status: 'stale', reasons: [LATE] });
    expect(overview.liquidations.data?.long.count).toBe(1_822);
    expect(overview.ribbon.data?.liquidations?.long.count).toBe(1_822);
  });

  it('says since when for a day without a row, and leaves the ribbon no zero', async () => {
    const overview = await overviewWith(STATS_AT - DAY_MS, QUIET_STATS);
    expect(overview.liquidations).toMatchObject({ status: 'stale', reasons: [LATE] });
    expect(overview.liquidations.data?.lastEventAt).toBe(STATS_AT - DAY_MS);
    expect(overview.ribbon.data?.liquidations ?? null).toBeNull();
    expect(overview.ribbon.reasons).toContain(LATE);
  });

  it('gives no figure at all for an empty table', async () => {
    const overview = await overviewWith(null, QUIET_STATS);
    expect(overview.liquidations).toMatchObject({ status: 'unavailable', reasons: [EMPTY], data: null });
    expect(overview.ribbon.data?.liquidations ?? null).toBeNull();
  });

  it('keeps a true zero when the window is quiet and the table is fresh', async () => {
    const overview = await overviewWith(STATS_AT - 60_000, QUIET_STATS);
    expect(overview.liquidations.status).toBe('ok');
    expect(overview.liquidations.data?.long).toEqual({ volumeUsd: 0, count: 0, share: null });
  });
});

describe('the Liquidations tab', () => {
  const FIGURES = ['totals', 'sides', 'byMarket', 'classes', 'top', 'cascades', 'chart'] as const;
  const answerWith = (lastEventAt: number | null, coins?: []) =>
    buildLiquidations(
      pageView('24h', {
        ...(coins && { coins }),
        quality: { futureRows: { count: 0, volumeUsd: 0 }, lastEventAt, ingestLagS: lastEventAt === null ? null : (PAGE_AT - lastEventAt) / 1000 },
      }),
      'all',
      PAGE_AT
    );

  it('is ok on a fresh table', () => {
    const answer = answerWith(PAGE_AT - LIQUIDATIONS_FEED_LATE_AFTER_MS);
    for (const key of FIGURES) expect(answer[key].status).toBe('ok');
  });

  it('marks every block stale when the recording is late', () => {
    const answer = answerWith(PAGE_AT - DAY_MS);
    for (const key of [...FIGURES, 'quality'] as const) expect(answer[key]).toMatchObject({ status: 'stale', reasons: [LATE] });
    expect(answer.totals.data?.events).toBeGreaterThan(0);
  });

  it('gives no figure for an empty table, and the quality block still says it is empty', () => {
    const answer = answerWith(null, []);
    for (const key of FIGURES) expect(answer[key]).toMatchObject({ status: 'unavailable', reasons: [EMPTY], data: null });
    expect(answer.quality.data).toMatchObject({ lastEventAt: null });
  });

  it('keeps a true zero for a perimeter that was quiet on a fresh table', () => {
    const answer = answerWith(PAGE_AT - 4_000, []);
    expect(answer.totals).toMatchObject({ status: 'ok', data: { events: 0 } });
  });
});

describe('the page of one market', () => {
  /** A market with no event of its own in the window: only the table's latest event says whether that is true. */
  async function marketWith(lastEventAt: number | null) {
    const store = new Map<string, string>();
    const service = new PerpsMarketLiquidationsService({
      repository: { readMarket: async () => ({ coin: null, buckets: [], top: [] }) },
      known: async () => knownMarkets(['BTC'], []),
      cache: {
        get: async (key: string) => store.get(key) ?? null,
        set: async (key: string, value: string) => void store.set(key, value),
      },
      feed: { lastEventAt: async () => lastEventAt },
      now: () => PAGE_AT,
    });
    const result = await service.get('BTC', '24h');
    if (result.kind !== 'ok') throw new Error(result.kind);
    return JSON.parse(result.answer.json).data;
  }

  it('says a quiet market is at zero when the table is fresh', async () => {
    const data = await marketWith(PAGE_AT - 4_000);
    expect(data.totals).toMatchObject({ status: 'ok', reasons: [], data: { events: 0 } });
    expect(data.lastEventAt).toBe(PAGE_AT - 4_000);
  });

  it('is stale when the latest event of the whole table is over 15 minutes old', async () => {
    const data = await marketWith(PAGE_AT - LIQUIDATIONS_FEED_LATE_AFTER_MS - 1);
    for (const key of ['totals', 'sides', 'top', 'chart']) expect(data[key]).toMatchObject({ status: 'stale', reasons: [LATE] });
    expect(data.lastEventAt).toBe(PAGE_AT - LIQUIDATIONS_FEED_LATE_AFTER_MS - 1);
  });

  it('gives no figure for an empty table', async () => {
    const data = await marketWith(null);
    for (const key of ['totals', 'sides', 'top', 'chart']) expect(data[key]).toMatchObject({ status: 'unavailable', reasons: [EMPTY], data: null });
    expect(data.lastEventAt).toBeNull();
  });
});

describe('PerpsLiquidationsFeedReader', () => {
  const harness = (lastEventAt: number | null) => {
    const clock = { now: PAGE_AT };
    const readQuality = jest.fn(async () => ({ futureRows: 0, futureVolumeUsd: 0, lastEventAt }));
    return { clock, readQuality, reader: new PerpsLiquidationsFeedReader({ readQuality }, () => clock.now) };
  };

  it('reads the table once a minute, whatever it holds', async () => {
    const { reader, clock, readQuality } = harness(null);
    await Promise.all([reader.lastEventAt(), reader.lastEventAt()]);
    clock.now += LIQUIDATIONS_FEED_MEMO_MS - 1;
    expect(await reader.lastEventAt()).toBeNull();
    expect(readQuality).toHaveBeenCalledTimes(1);
    clock.now += 1;
    await reader.lastEventAt();
    expect(readQuality).toHaveBeenCalledTimes(2);
  });

  it('rejects when the database cannot be read, and tries again on the next call', async () => {
    const { reader, readQuality } = harness(PAGE_AT);
    readQuality.mockRejectedValueOnce(new Error('database down'));
    await expect(reader.lastEventAt()).rejects.toThrow('database down');
    expect(await reader.lastEventAt()).toBe(PAGE_AT);
  });
});
