/**
 * What the Overview keeps of its own past: which stored sample stands for a
 * moment, "vs yesterday", the revenue block's 30 daily points and what it does
 * with gaps, and what is worth sampling at all.
 */
import { revenueBlockSchema } from '../../../src/contracts/perps/revenue';
import {
  DAY_MS,
  EXACT_WITHIN_MS,
  HOUR_MS,
  REVENUE_DAYS,
  SAMPLE_TOLERANCE_MS,
  buildRevenue,
  changeSince,
  hip3FeesUsd,
  nearestSample,
  overviewSamples,
  sampleOf24hAgo,
  sampleTime,
  utcDay,
} from '../../../src/services/perps/perps.history';
import type { Hip3UniverseMarket } from '../../../src/services/hip3/hip3-universe.core';
import type { PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { METRIC, type MetricHistoryPoint } from '../../../src/types/metrics-history.types';
import { PerpsSnapshotService } from '../../../src/services/perps/perps.snapshot.service';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';
import { feesMeta, growing, hourlyRows } from '../../fixtures/perps/history-inputs';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

/** 2026-12-06 09:41 UTC. Today's 00:00 UTC is DAY_0. */
const NOW = Date.UTC(2026, 11, 6, 9, 41, 0);
const TODAY = Date.UTC(2026, 11, 6);
const FIRST_BUCKET = TODAY - 32 * DAY_MS;
const LAST_BUCKET = Math.floor(NOW / HOUR_MS) * HOUR_MS;

const fees = (overrides: Partial<Parameters<typeof hourlyRows>[0]> = {}): MetricHistoryPoint[] =>
  hourlyRows({ from: FIRST_BUCKET, to: LAST_BUCKET, value: growing(4_000_000), meta: feesMeta, ...overrides });

describe('which sample stands for a moment', () => {
  it('reads a sample at the time it records, and estimates the time of an older row from its hour', () => {
    const recorded: MetricHistoryPoint = { time: TODAY, value: 1, meta: { sampledAt: TODAY + 31 * 60_000 } };
    expect(sampleTime(recorded)).toEqual({ at: TODAY + 31 * 60_000, known: true });
    // Written every 5 minutes, the last sample of an hour is read at about :55.
    expect(sampleTime({ time: TODAY, value: 1, meta: { feesSpot: 3 } })).toEqual({ at: TODAY + 55 * 60_000, known: false });
    expect(sampleTime({ time: TODAY, value: 1, meta: null })).toEqual({ at: TODAY + 55 * 60_000, known: false });
  });

  it('takes the closest sample within 90 minutes, the earlier on a tie, and none beyond', () => {
    const rows = fees();
    const found = nearestSample(rows, TODAY);
    // The row labelled 23:00 was read at 23:55, five minutes before midnight: not the row labelled 00:00, read at 00:55.
    expect(found?.point.time).toBe(TODAY - HOUR_MS);
    expect(found?.offsetMs).toBe(5 * 60_000);

    const two: MetricHistoryPoint[] = [
      { time: 0, value: 1, meta: { sampledAt: TODAY - 10 * 60_000 } },
      { time: 0, value: 2, meta: { sampledAt: TODAY + 10 * 60_000 } },
    ];
    expect(nearestSample(two, TODAY)?.point.value).toBe(1);
    expect(nearestSample([{ time: 0, value: 1, meta: { sampledAt: TODAY + SAMPLE_TOLERANCE_MS + 1 } }], TODAY)).toBeNull();
    expect(nearestSample([{ time: 0, value: 1, meta: { sampledAt: TODAY + SAMPLE_TOLERANCE_MS } }], TODAY)).not.toBeNull();
    expect(nearestSample([], TODAY)).toBeNull();
  });

  it('never uses a sample with no value', () => {
    const rows: MetricHistoryPoint[] = [{ time: 0, value: 0, meta: { sampledAt: TODAY } }, { time: 0, value: Number.NaN, meta: { sampledAt: TODAY } }];
    expect(nearestSample(rows, TODAY)).toBeNull();
  });
});

describe('vs yesterday', () => {
  const series = hourlyRows({ from: NOW - 30 * HOUR_MS, to: LAST_BUCKET, value: growing(0) });

  it('compares with the sample read 24 hours earlier, and says when it was read', () => {
    const past = sampleOf24hAgo(series, NOW);
    expect(past).not.toBeNull();
    expect(Math.abs((past?.at as number) - (NOW - DAY_MS))).toBeLessThanOrEqual(30 * 60_000);
    expect(changeSince(2 * (past?.value as number), past)).toBeCloseTo(1, 12);
    expect(changeSince((past?.value as number) / 2, past)).toBeCloseTo(-0.5, 12);
  });

  it('is null for the first 24 hours of the series, never a figure from another series', () => {
    const young = hourlyRows({ from: NOW - 10 * HOUR_MS, to: LAST_BUCKET, value: growing(0) });
    expect(sampleOf24hAgo(young, NOW)).toBeNull();
    expect(sampleOf24hAgo([], NOW)).toBeNull();
    // Exactly 24 h of series with its first sample 23 h ago is still too young.
    expect(sampleOf24hAgo(hourlyRows({ from: NOW - 23 * HOUR_MS, to: LAST_BUCKET, value: growing(0) }), NOW)).toBeNull();
  });

  it('is null when the hour 24 h back has a hole longer than the tolerance, and fills in from a close one when it can', () => {
    const target = NOW - DAY_MS;
    const hole = hourlyRows({ from: NOW - 30 * HOUR_MS, to: LAST_BUCKET, value: growing(0), missing: (bucket) => Math.abs(bucket + 55 * 60_000 - target) < 3 * HOUR_MS });
    expect(sampleOf24hAgo(hole, NOW)).toBeNull();
    const small = hourlyRows({ from: NOW - 30 * HOUR_MS, to: LAST_BUCKET, value: growing(0), missing: (bucket) => Math.abs(bucket + 55 * 60_000 - target) < 40 * 60_000 });
    expect(sampleOf24hAgo(small, NOW)).not.toBeNull();
  });

  it('is null when the total now is unknown or the old one is 0', () => {
    expect(changeSince(null, { value: 5, at: 1 })).toBeNull();
    expect(changeSince(5, null)).toBeNull();
    expect(changeSince(5, { value: 0, at: 1 })).toBeNull();
  });
});

describe('the revenue block', () => {
  it('has 30 daily points, the 30 UTC days before today, oldest first, each the 24 h window read at the next 00:00 UTC', () => {
    const read = buildRevenue(fees(), NOW);
    const block = read?.block;
    expect(block?.daily).toHaveLength(REVENUE_DAYS);
    expect(block?.daily[0].day).toBe(utcDay(TODAY - 30 * DAY_MS));
    expect(block?.daily[29].day).toBe('2026-12-05');
    expect(block?.coverage).toEqual({ from: '2026-11-06', to: '2026-12-05', days: 30, missing: [] });

    // The day 2026-12-05 is the window read at 2026-12-06 00:00 UTC: the row labelled 23:00, read at 23:55.
    const readAt = TODAY - 5 * 60_000;
    expect(block?.daily[29]).toEqual({
      day: '2026-12-05',
      fees: 4_000_000 + readAt / HOUR_MS,
      perp: 2_000 + readAt / HOUR_MS,
      spot: 1_000 + readAt / HOUR_MS,
      hip3: null,
      quality: 'exact',
    });
  });

  it('gives the rolling 24 h figure from the latest sample, with its parts and the time it was read', () => {
    const read = buildRevenue(fees({ meta: (at) => ({ ...feesMeta(at), hip3Fees24h: 140_170.25 }) }), NOW);
    const latestReadAt = LAST_BUCKET + 55 * 60_000;
    expect(read?.block).toMatchObject({
      fees24hUsd: 4_000_000 + latestReadAt / HOUR_MS,
      perpUsd: 2_000 + latestReadAt / HOUR_MS,
      spotUsd: 1_000 + latestReadAt / HOUR_MS,
      hip3Usd: 140_170.25,
      nativePerpUsd: null,
      definition: { current: 'rolling-24h', daily: 'utc-day' },
    });
    expect(read?.readAt).toBe(latestReadAt);
    expect(read?.measuredAt).toBe(latestReadAt);
  });

  it('calls a point nearest, not exact, when the closest sample is more than 10 minutes from 00:00 UTC', () => {
    // The loop was off for the end of 2026-12-04: its window is read at 23:20, 40 minutes early.
    const day = Date.UTC(2026, 11, 5);
    const rows = fees({ missing: (bucket) => bucket === day - HOUR_MS, meta: feesMeta }).map((row) =>
      row.time === day - 2 * HOUR_MS ? { ...row, meta: { ...row.meta, sampledAt: day - 40 * 60_000 } } : row
    );
    const point = buildRevenue(rows, NOW)?.block.daily.find((d) => d.day === '2026-12-04');
    expect(point?.quality).toBe('nearest');
    // The row labelled 22:00 (value from its original 22:55 read) is the one nearest to midnight now.
    expect(point?.fees).toBe(4_000_000 + (day - 2 * HOUR_MS + 55 * 60_000) / HOUR_MS);
    expect(40 * 60_000).toBeGreaterThan(EXACT_WITHIN_MS);
  });

  it('never calls a row exact when the time it was read was not stored', () => {
    const read = buildRevenue(fees({ withoutSampledAt: true }), NOW);
    expect(read?.block.daily).toHaveLength(30);
    expect(read?.block.daily.every((d) => d.quality === 'nearest')).toBe(true);
    // Still the row labelled 23:00 for the day that ends at midnight.
    expect(read?.block.daily[29].fees).toBe(4_000_000 + (TODAY - 5 * 60_000) / HOUR_MS);
    expect(read?.readAt).toBeNull();
    expect(read?.measuredAt).toBe(LAST_BUCKET + HOUR_MS);
  });

  it('leaves a day with no sample missing, and does not fill it with 0 or with its neighbour', () => {
    // The loop was down from 2026-11-10 21:00 to 2026-11-11 03:00 UTC: the window read at 2026-11-11 00:00 is missing.
    const down = Date.UTC(2026, 10, 10, 21);
    const rows = fees({ missing: (bucket) => bucket >= down && bucket <= down + 6 * HOUR_MS });
    const block = buildRevenue(rows, NOW)?.block;
    expect(block?.coverage.missing).toEqual(['2026-11-10']);
    expect(block?.coverage.days).toBe(29);
    expect(block?.daily).toHaveLength(29);
    expect(block?.daily.map((d) => d.day)).not.toContain('2026-11-10');
    expect(block?.daily.every((d) => d.fees > 0)).toBe(true);
    expect(block?.vsPrev7d).not.toBeNull();
  });

  it('does not borrow a sample from outside the 90 minutes', () => {
    // Only the row read at 22:25 remains around midnight: 95 minutes away.
    const day = Date.UTC(2026, 11, 5);
    const rows = fees({ missing: (bucket) => bucket >= day - 2 * HOUR_MS && bucket <= day + 2 * HOUR_MS }).concat({
      time: day - 2 * HOUR_MS,
      value: 7,
      meta: { sampledAt: day - 95 * 60_000 },
    });
    const block = buildRevenue(rows.sort((a, b) => a.time - b.time), NOW)?.block;
    expect(block?.coverage.missing).toEqual(['2026-12-04']);
  });

  it('keeps the HIP-3 part null for the days sampled before it existed, never 0', () => {
    const rows = fees({ meta: (at) => (at >= Date.UTC(2026, 11, 3) ? { ...feesMeta(at), hip3Fees24h: 100_000 } : feesMeta(at)) });
    const daily = buildRevenue(rows, NOW)?.block.daily as Array<{ day: string; hip3: number | null }>;
    expect(daily.find((d) => d.day === '2026-12-01')?.hip3).toBeNull();
    expect(daily.find((d) => d.day === '2026-12-03')?.hip3).toBe(100_000);
    expect(daily.find((d) => d.day === '2026-12-05')?.hip3).toBe(100_000);
  });

  it('has a trend only when all of the latest 14 days are present', () => {
    // The last 7 days average 2 x the 7 before.
    const doubled = fees({ value: (at) => (at >= TODAY - 6 * DAY_MS - HOUR_MS ? 2_000_000 : 1_000_000) });
    expect(buildRevenue(doubled, NOW)?.block.vsPrev7d).toBeCloseTo(1, 12);

    // One day missing among the 14: no trend, not a trend over 13.
    const hole = Date.UTC(2026, 11, 2, 22);
    const holed = fees({ value: (at) => (at >= TODAY - 6 * DAY_MS - HOUR_MS ? 2_000_000 : 1_000_000), missing: (bucket) => bucket >= hole && bucket <= hole + 5 * HOUR_MS });
    const block = buildRevenue(holed, NOW)?.block;
    expect(block?.coverage.missing).toEqual(['2026-12-02']);
    expect(block?.vsPrev7d).toBeNull();

    // A series that has been sampled for 10 days has no trend.
    const young = fees({ from: TODAY - 10 * DAY_MS });
    expect(buildRevenue(young, NOW)?.block.vsPrev7d).toBeNull();
    expect(buildRevenue(young, NOW)?.block.coverage.days).toBeLessThan(15);
  });

  it('puts the days before the first sample in `missing` and keeps the ones it has', () => {
    const young = fees({ from: TODAY - 10 * DAY_MS + HOUR_MS });
    const block = buildRevenue(young, NOW)?.block;
    expect(block?.daily.length).toBe(10);
    expect(block?.coverage.missing).toHaveLength(20);
    expect(block?.coverage.days + (block?.coverage.missing.length as number)).toBe(30);
  });

  it('turns over at midnight: today is never a point, the day that just ended is', () => {
    const justAfterMidnight = TODAY + 2 * 60_000;
    const after = buildRevenue(fees({ to: TODAY }), justAfterMidnight)?.block;
    expect(after?.daily[29].day).toBe('2026-12-05');
    expect(after?.coverage.to).toBe('2026-12-05');
    const justBefore = buildRevenue(fees({ to: TODAY - HOUR_MS }), TODAY - 2 * 60_000)?.block;
    expect(justBefore?.daily[29].day).toBe('2026-12-04');
  });

  it('is null with no sample at all, and every block it builds passes its contract', () => {
    expect(buildRevenue([], NOW)).toBeNull();
    expect(buildRevenue([{ time: TODAY, value: 0, meta: null }], NOW)).toBeNull();
    for (const rows of [fees(), fees({ withoutSampledAt: true }), fees({ from: TODAY - 3 * DAY_MS }), fees({ missing: (b) => b % (2 * HOUR_MS) === 0 })]) {
      const block = buildRevenue(rows, NOW)?.block;
      expect(revenueBlockSchema.safeParse(JSON.parse(JSON.stringify(block))).error).toBeUndefined();
    }
  });

  it('reads a sample without the split as null parts, not 0', () => {
    const read = buildRevenue([{ time: LAST_BUCKET, value: 5_000_000, meta: { sampledAt: NOW } }], NOW);
    expect(read?.block).toMatchObject({ fees24hUsd: 5_000_000, perpUsd: null, spotUsd: null, hip3Usd: null, daily: [] });
    expect(read?.block.coverage.days).toBe(0);
    expect(read?.block.coverage.missing).toHaveLength(30);
  });
});

describe('the HIP-3 fees of the last 24 hours', () => {
  const market = (coin: string, fees24hUsd: number | null | undefined, isHalted = false): Hip3UniverseMarket => ({
    coin,
    dex: coin.split(':')[0],
    isHalted,
    maxLeverage: 10,
    live: null,
    reference:
      fees24hUsd === undefined
        ? null
        : { markPx: 1, oraclePx: 1, fundingRate: 0, openInterest: 1, volume24hUsd: 1, fees24hUsd, trades24h: 1, totalVolumeUsd: 1, totalFeesUsd: 1, updatedAt: 1, readAt: 1 },
  });

  it('sums the markets own fees, halted ones included', () => {
    expect(hip3FeesUsd([market('xyz:A', 10), market('xyz:B', 5.5), market('flx:C', 0, true)])).toBe(15.5);
  });

  it('is null when a market that is not halted has no figure: a smaller sum is not the whole', () => {
    expect(hip3FeesUsd([market('xyz:A', 10), market('xyz:B', undefined)])).toBeNull();
    expect(hip3FeesUsd([market('xyz:A', 10), market('xyz:B', null)])).toBeNull();
  });

  it('ignores a halted market that nobody reads, and is null when no market has a figure', () => {
    expect(hip3FeesUsd([market('xyz:A', 10), market('old:Z', undefined, true)])).toBe(10);
    expect(hip3FeesUsd([market('old:Z', undefined, true)])).toBeNull();
    expect(hip3FeesUsd([])).toBeNull();
  });
});

describe('the samples of the Overview totals', () => {
  async function snapshotOf(copies: { native: boolean; hip3: boolean }, hip3Age = 12_000): Promise<PerpsSnapshot> {
    const now = NOW;
    return (await new PerpsSnapshotService({
      readNative: async () => (copies.native ? { contexts: FULL_NATIVE, at: now - 1_500 } : null),
      readHip3: async () => (copies.hip3 ? { ...FULL_HIP3, readAt: now - 40_000, liveAt: now - hip3Age } : null),
      now: () => now,
    }).get()) as PerpsSnapshot;
  }

  it('takes both totals from the rows the page is built from, with their parts and the time of the sample', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    const { samples, skipped } = overviewSamples(snapshot, NOW);
    expect(skipped).toBeNull();
    const { volumeUsd, oiUsd } = snapshot.perps.totals;
    expect(samples).toEqual([
      { metric: METRIC.PERPS_OV_VOLUME_24H, value: volumeUsd.total, meta: { native: volumeUsd.native, hip3: volumeUsd.hip3, sampledAt: NOW } },
      { metric: METRIC.PERPS_OV_OI, value: oiUsd.total, meta: { native: oiUsd.native, hip3: oiUsd.hip3, sampledAt: NOW } },
    ]);
    expect(samples[0].value).toBe((volumeUsd.native as number) + (volumeUsd.hip3 as number));
  });

  it('writes nothing when a source has no copy: a native-only total written as the total would be a fake drop', async () => {
    for (const copies of [{ native: true, hip3: false }, { native: false, hip3: true }]) {
      const result = overviewSamples(await snapshotOf(copies), NOW);
      expect(result.samples).toEqual([]);
      expect(result.skipped).toMatch(/no copy/);
    }
  });

  it('writes nothing when an input is stale, or when there is no snapshot', async () => {
    const stale = overviewSamples(await snapshotOf({ native: true, hip3: true }, 5 * 60_000), NOW);
    expect(stale.samples).toEqual([]);
    expect(stale.skipped).toMatch(/stale/);
    expect(overviewSamples(null, NOW)).toEqual({ samples: [], skipped: 'no snapshot' });
  });
});
