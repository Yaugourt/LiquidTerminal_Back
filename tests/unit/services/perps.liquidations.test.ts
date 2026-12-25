/**
 * The liquidation figures of the Overview: the reshaping of the stats and chart
 * services' answers (events with no side kept apart, the average recomputed),
 * and the reader that keeps the database from being asked on every request.
 */
import {
  LIQUIDATIONS_KEEP_MS,
  LIQUIDATIONS_MEMO_MS,
  LIQUIDATIONS_RETRY_MS,
  LIQUIDATIONS_STALE_AFTER_MS,
  LIQUIDATIONS_WAIT_MS,
  PerpsLiquidationsReader,
  toLiquidations,
  type LiquidationsSources,
} from '../../../src/services/perps/perps.liquidations';
import { liquidationsSchema } from '../../../src/contracts/perps/overview';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { STATS_AT, chartResult, statsResult } from '../../fixtures/perps/liquidations-inputs';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// The default sources are the two services and the latest-event reader, which reach the database: never used here.
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({ HistoricalStatsService: {} }));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({ HistoricalChartService: {} }));

describe('toLiquidations', () => {
  const data = toLiquidations(statsResult(), chartResult());

  it('splits long and short, with each side its part of the two', () => {
    expect(data.long).toEqual({ volumeUsd: 23_845_310.55, count: 1_822, share: 23_845_310.55 / (23_845_310.55 + 31_471_902.1) });
    expect(data.short.count).toBe(2_392);
    expect(data.long.share + (data.short.share as number)).toBeCloseTo(1, 12);
  });

  it('keeps the events with no side apart, out of the shares and the average', () => {
    expect(data.unsided).toEqual({ count: 289, volumeUsd: 4_006_407.7 });
    // The stored average divides everything by every event (13,173.99); this one divides the sided volume by the sided events.
    expect(data.avgSizeUsd).toBeCloseTo(55_317_212.65 / 4_214, 6);
    expect(data.avgSizeUsd).not.toBeCloseTo(13_173.99, 0);
  });

  it('carries the largest liquidation and the top coin, and the histogram in epoch ms with its empty bucket kept', () => {
    expect(data.maxUsd).toBe(1_204_551.12);
    expect(data.topCoin).toEqual({ coin: 'BTC', volumeUsd: 9_410_223.8 });
    expect(data.bucketMinutes).toBe(30);
    expect(data.buckets).toHaveLength(48);
    expect(data.buckets?.[8]).toEqual({ t: expect.any(Number), longUsd: 0, shortUsd: 0, longCount: 0, shortCount: 0 });
    expect((data.buckets?.[1].t ?? 0) - (data.buckets?.[0].t ?? 0)).toBe(30 * 60_000);
    expect(liquidationsSchema.safeParse({ ...data, lastEventAt: STATS_AT }).success).toBe(true);
  });

  it('says null, not 0 and not N/A, when there is no event at all, but keeps the true zeros', () => {
    const empty = toLiquidations(
      statsResult({ totalVolume_USD: 0, liquidationsCount: 0, longCount: 0, shortCount: 0, longVolume_USD: 0, shortVolume_USD: 0, topCoin: 'N/A', topCoinVolume_USD: 0, avgSize_USD: 0, maxLiq_USD: 0 }),
      chartResult()
    );
    expect(empty.long).toEqual({ volumeUsd: 0, count: 0, share: null });
    expect(empty.short).toEqual({ volumeUsd: 0, count: 0, share: null });
    expect([empty.avgSizeUsd, empty.maxUsd, empty.topCoin]).toEqual([null, null, null]);
    expect(empty.unsided).toEqual({ count: 0, volumeUsd: 0 });
    expect(liquidationsSchema.safeParse({ ...empty, lastEventAt: STATS_AT }).success).toBe(true);
  });

  it('has no histogram, rather than an empty one, when the chart is missing', () => {
    expect(toLiquidations(statsResult(), null).buckets).toBeNull();
  });

  it('never gives a negative count or volume for the unsided events', () => {
    const odd = toLiquidations(statsResult({ liquidationsCount: 4_000, totalVolume_USD: 50_000_000 }), null);
    expect(odd.unsided).toEqual({ count: 0, volumeUsd: 0 });
  });
});

interface Harness {
  reader: PerpsLiquidationsReader;
  clock: { now: number };
  calls: { stats: number; chart: number };
  fail: { stats: boolean; chart: boolean; lastEvent: boolean };
  /** When set, the stats read waits for this to be resolved. */
  gate: { release: (() => void) | null; hold: boolean };
}

function harness(): Harness {
  const clock = { now: STATS_AT + 5_000 };
  const calls = { stats: 0, chart: 0 };
  const fail = { stats: false, chart: false, lastEvent: false };
  const gate: Harness['gate'] = { release: null, hold: false };
  const sources: LiquidationsSources = {
    getStats: async () => {
      calls.stats++;
      if (gate.hold) await new Promise<void>((resolve) => { gate.release = resolve; });
      if (fail.stats) throw new Error('database down');
      return statsResult({}, clock.now - 5_000);
    },
    getChart: async () => {
      calls.chart++;
      if (fail.chart) throw new Error('chart failed');
      return chartResult(clock.now - 5_000);
    },
    getLastEventAt: async () => {
      if (fail.lastEvent) throw new Error('database down');
      return clock.now - 5_000;
    },
    now: () => clock.now,
  };
  return { reader: new PerpsLiquidationsReader(sources), clock, calls, fail, gate };
}

describe('PerpsLiquidationsReader', () => {
  it('reads both services once for the requests of one window', async () => {
    const h = harness();
    const reads = await Promise.all([h.reader.read(), h.reader.read(), h.reader.read()]);
    expect(h.calls).toEqual({ stats: 1, chart: 1 });
    expect(reads[0]).toBe(reads[1]);
    expect(reads[0]?.status).toBe('ok');
    expect(reads[0]?.readAt).toBe(STATS_AT);
    h.clock.now += LIQUIDATIONS_MEMO_MS - 1;
    await h.reader.read();
    expect(h.calls.stats).toBe(1);
    h.clock.now += 1;
    await h.reader.read();
    expect(h.calls.stats).toBe(2);
  });

  it('serves the figures without the histogram, partial, when only the chart fails', async () => {
    const h = harness();
    h.fail.chart = true;
    const read = await h.reader.read();
    expect(read?.status).toBe('partial');
    expect(read?.reasons).toEqual([PERPS_REASON.LIQUIDATIONS_CHART_NO_DATA]);
    expect(read?.data.buckets).toBeNull();
    expect(read?.data.long.count).toBe(1_822);
  });

  it('is null when the stats fail and nothing was ever read, and leaves the database alone for 15 s', async () => {
    const h = harness();
    h.fail.stats = true;
    expect(await h.reader.read()).toBeNull();
    h.clock.now += LIQUIDATIONS_RETRY_MS - 1;
    expect(await h.reader.read()).toBeNull();
    expect(h.calls.stats).toBe(1);
    h.clock.now += 1;
    h.fail.stats = false;
    expect((await h.reader.read())?.status).toBe('ok');
    expect(h.calls.stats).toBe(2);
  });

  it('counts the latest event it cannot read as a failed read: the figures could be a stopped recording', async () => {
    const h = harness();
    h.fail.lastEvent = true;
    expect(await h.reader.read()).toBeNull();
  });

  it('serves the last good read when the database goes down, stale after 3 minutes, then none after 5', async () => {
    const h = harness();
    const good = await h.reader.read();
    h.fail.stats = true;

    h.clock.now += LIQUIDATIONS_MEMO_MS;
    const recent = await h.reader.read();
    expect(recent?.status).toBe('ok');
    expect(recent?.data).toBe(good?.data);

    h.clock.now += LIQUIDATIONS_STALE_AFTER_MS;
    const old = await h.reader.read();
    expect(old?.status).toBe('stale');
    expect(old?.reasons).toEqual([PERPS_REASON.LIQUIDATIONS_STALE]);
    expect(old?.readAt).toBe(STATS_AT);

    h.clock.now += LIQUIDATIONS_KEEP_MS;
    expect(await h.reader.read()).toBeNull();
  });

  it('does not make a request wait on a slow database: it gets the last read, or none, after 1.5 s', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const h = harness();
      h.gate.hold = true;
      const pending = h.reader.read();
      await jest.advanceTimersByTimeAsync(LIQUIDATIONS_WAIT_MS);
      expect(await pending).toBeNull();
      // The read goes on; the next request joins it instead of starting another.
      const joined = h.reader.read();
      h.gate.hold = false;
      h.gate.release?.();
      expect((await joined)?.status).toBe('ok');
      expect(h.calls.stats).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
