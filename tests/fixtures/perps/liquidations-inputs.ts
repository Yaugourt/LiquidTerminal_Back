import type { HistoricalStatsResult } from '../../../src/services/liquidations/liquidations.historical-stats.service';
import type { ChartBucket, HistoricalChartResult } from '../../../src/types/historical.types';

/**
 * What the liquidation stats and chart services answer for the last 24 hours,
 * shaped like the mockup's reading of 2026-11-21: 4,214 events with a side,
 * 289 without one, an average of about 13,127 over the first and of 13,173
 * over all. The figures are made up to that shape (the mockup's own are not
 * kept), so a test that uses them checks arithmetic, not a market.
 */

export const STATS_AT = Date.UTC(2026, 10, 21, 9, 41, 0);

export function statsResult(overrides: Partial<HistoricalStatsResult['stats']> = {}, computedAt: number = STATS_AT): HistoricalStatsResult {
  return {
    stats: {
      totalVolume_USD: 59_323_620.35,
      liquidationsCount: 4_503,
      longCount: 1_822,
      shortCount: 2_392,
      longVolume_USD: 23_845_310.55,
      shortVolume_USD: 31_471_902.1,
      topCoin: 'BTC',
      topCoinVolume_USD: 9_410_223.8,
      avgSize_USD: 13_173.99,
      maxLiq_USD: 1_204_551.12,
      ...overrides,
    },
    filters: { period: '24h', coin: null },
    metadata: {
      computedAt: new Date(computedAt).toISOString(),
      cacheTTL: 60,
      nextUpdateAt: new Date(computedAt + 60_000).toISOString(),
      dataFrom: new Date(computedAt - 86_400_000).toISOString(),
      dataTo: new Date(computedAt).toISOString(),
    },
  };
}

/** 48 half-hour buckets ending at `computedAt`; the ninth is empty, as a quiet half hour is (zeros, not dropped). */
export function chartResult(computedAt: number = STATS_AT): HistoricalChartResult {
  const step = 30 * 60_000;
  const first = Math.floor((computedAt - 86_400_000) / step) * step;
  const buckets: ChartBucket[] = Array.from({ length: 48 }, (_, i) => {
    const empty = i === 8;
    const long = empty ? 0 : 400_000 + i * 11_000;
    const short = empty ? 0 : 600_000 + ((i * 7) % 5) * 90_000;
    return {
      timestamp: new Date(first + i * step).toISOString(),
      totalVolume_USD: long + short,
      count: empty ? 0 : 60 + i,
      longVolume_USD: long,
      shortVolume_USD: short,
      longCount: empty ? 0 : 25 + i,
      shortCount: empty ? 0 : 35,
    };
  });
  return {
    buckets,
    filters: { period: '24h', coin: null, bucketSizeMinutes: 30 },
    metadata: {
      computedAt: new Date(computedAt).toISOString(),
      dataFrom: new Date(first).toISOString(),
      dataTo: new Date(computedAt).toISOString(),
      totalBuckets: buckets.length,
      cacheTTL: 30,
    },
  };
}
