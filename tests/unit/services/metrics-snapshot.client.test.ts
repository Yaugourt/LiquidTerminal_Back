/**
 * What the metrics loop writes every 5 minutes: the Overview's own totals from
 * the page's rows (and nothing when the snapshot is not whole), and the HIP-3
 * part and the time of the read added to the fees sample, without a paid call.
 */
import { MetricsSnapshotClient } from '../../../src/clients/metrics/metrics-snapshot.client';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { METRIC } from '../../../src/types/metrics-history.types';
import { PerpsSnapshotService, type PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { PerpsMarketHourlyService } from '../../../src/services/perps/perps.market-hourly.service';
import type { Hip3UniverseMarket } from '../../../src/services/hip3/hip3-universe.core';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockUpsert = jest.fn();
const mockFindMany = jest.fn();
jest.mock('../../../src/core/prisma.historical.service', () => ({
  prismaHistorical: { metricSnapshot: { upsert: (...args: unknown[]) => mockUpsert(...args), findMany: (...args: unknown[]) => mockFindMany(...args) } },
}));
jest.mock('../../../src/utils/distributedLock', () => ({
  withDistributedLock: async (_key: string, _ttl: number, fn: () => Promise<void>) => {
    await fn();
    return true;
  },
}));

const mockGlobalStats = jest.fn();
jest.mock('../../../src/services/perp/perpStats.service', () => ({
  PerpGlobalStatsService: { getInstance: () => ({ getPerpGlobalStats: () => mockGlobalStats() }) },
}));
const mockActiveTraders = jest.fn();
const mockTotalFees = jest.fn();
jest.mock('../../../src/clients/hypedexer/rest/overview/overview-indexer.client', () => ({
  HypeDexerOverviewIndexerClient: {
    getInstance: () => ({ getActiveTraders24h: () => mockActiveTraders(), getTotalFees24h: () => mockTotalFees() }),
  },
}));
const mockUniverse = jest.fn();
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: { getInstance: () => ({ getUniverse: () => mockUniverse() }) },
  HIP3_LIVE_MAX_AGE_MS: 100_000,
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

const T0 = Date.UTC(2026, 11, 6, 9, 41, 0);
const HOUR = Date.UTC(2026, 11, 6, 9);
const HOUR_MS = 3_600_000;

const universeMarket = (coin: string, fees: number | null, isHalted = false): Hip3UniverseMarket => ({
  coin,
  dex: coin.split(':')[0],
  isHalted,
  maxLeverage: 10,
  live: null,
  reference: fees === null ? null : { markPx: 1, oraclePx: 1, fundingRate: 0, openInterest: 1, volume24hUsd: 1, fees24hUsd: fees, trades24h: 1, totalVolumeUsd: 1, totalFeesUsd: 1, updatedAt: 1, readAt: 1 },
});

/** The real `get`, kept before the loop's snapshot is replaced by a spy. */
const realGet = PerpsSnapshotService.prototype.get;

async function snapshotOf(copies: { native: boolean; hip3: boolean }): Promise<PerpsSnapshot> {
  const service = new PerpsSnapshotService({
    readNative: async () => (copies.native ? { contexts: FULL_NATIVE, at: T0 - 1_500 } : null),
    readHip3: async () => (copies.hip3 ? { ...FULL_HIP3, readAt: T0 - 40_000, liveAt: T0 - 12_000 } : null),
    now: () => T0,
  });
  return (await realGet.call(service)) as PerpsSnapshot;
}

const writtenFor = (metric: string): Array<{ time: Date; value: number; meta: Record<string, number> }> =>
  mockUpsert.mock.calls.filter(([arg]) => arg.where.metric_time.metric === metric).map(([arg]) => ({ time: arg.where.metric_time.time, value: arg.create.value, meta: arg.create.meta }));

let client: MetricsSnapshotClient;
let snapshots: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers({ now: T0, doNotFake: ['nextTick', 'setImmediate'] });
  mockUpsert.mockReset().mockResolvedValue(undefined);
  mockGlobalStats.mockReset().mockResolvedValue({ totalOpenInterest: 1, totalVolume24h: 1, hlpTvl: 1, totalPairs: 1 });
  mockActiveTraders.mockReset().mockResolvedValue({ value: 10, variationPct: 1 });
  mockTotalFees.mockReset().mockResolvedValue({ totalFees: 4_500_000, feesSpot: 1_000_000, feesPerpUsdc: 3_500_000 });
  mockUniverse.mockReset().mockResolvedValue({ markets: [universeMarket('xyz:A', 100_000), universeMarket('xyz:B', 40_170.25)] });
  (logDeduplicator.warn as jest.Mock).mockClear();
  snapshots = jest.spyOn(PerpsSnapshotService.prototype, 'get');
  client = MetricsSnapshotClient.getInstance();
});
afterEach(() => {
  jest.useRealTimers();
  snapshots.mockRestore();
});

const sample = (): Promise<void> => (client as unknown as { collectAndPersist: () => Promise<void> }).collectAndPersist();

describe('the Overview totals', () => {
  it('writes the total volume and the total open interest of the page, with their parts and the time they were read, into the hour of the sample', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    snapshots.mockResolvedValue(snapshot);
    await sample();

    const { volumeUsd, oiUsd } = snapshot.perps.totals;
    expect(writtenFor(METRIC.PERPS_OV_VOLUME_24H)).toEqual([{ time: new Date(HOUR), value: volumeUsd.total, meta: { native: volumeUsd.native, hip3: volumeUsd.hip3, sampledAt: T0 } }]);
    expect(writtenFor(METRIC.PERPS_OV_OI)).toEqual([{ time: new Date(HOUR), value: oiUsd.total, meta: { native: oiUsd.native, hip3: oiUsd.hip3, sampledAt: T0 } }]);
  });

  it('skips the hour when a source has no copy, writes nothing for the totals, and logs it once for the hour', async () => {
    snapshots.mockResolvedValue(await snapshotOf({ native: true, hip3: false }));
    await sample();
    jest.setSystemTime(T0 + 5 * 60_000);
    await sample();
    jest.setSystemTime(T0 + 10 * 60_000);
    await sample();

    expect(writtenFor(METRIC.PERPS_OV_VOLUME_24H)).toEqual([]);
    expect(writtenFor(METRIC.PERPS_OV_OI)).toEqual([]);
    const skipLines = (logDeduplicator.warn as jest.Mock).mock.calls.filter(([message]) => /not sampled/.test(message));
    expect(skipLines).toHaveLength(1);
    expect(skipLines[0][1].reason).toMatch(/no copy/);

    // The next hour says it again, once.
    jest.setSystemTime(T0 + HOUR_MS);
    await sample();
    await sample();
    expect((logDeduplicator.warn as jest.Mock).mock.calls.filter(([message]) => /not sampled/.test(message))).toHaveLength(2);
  });

  it('keeps what an earlier whole sample of the hour wrote when a later one of the same hour is partial', async () => {
    snapshots.mockResolvedValue(await snapshotOf({ native: true, hip3: true }));
    await sample();
    const calls = mockUpsert.mock.calls.length;
    snapshots.mockResolvedValue(await snapshotOf({ native: true, hip3: false }));
    jest.setSystemTime(T0 + 5 * 60_000);
    await sample();
    const overviewWrites = mockUpsert.mock.calls.slice(calls).filter(([arg]) => arg.where.metric_time.metric.startsWith('perps_ov_'));
    expect(overviewWrites).toEqual([]);
  });

  it('does not stop the other samples when the snapshot cannot be built', async () => {
    snapshots.mockRejectedValue(new Error('boom'));
    await sample();
    expect(writtenFor(METRIC.TOTAL_FEES_24H)).toHaveLength(1);
    expect(writtenFor(METRIC.PERPS_OV_OI)).toEqual([]);
  });
});

describe('the hourly table of the markets', () => {
  let hourly: jest.SpyInstance;
  beforeEach(() => {
    hourly = jest.spyOn(PerpsMarketHourlyService.prototype, 'sample').mockResolvedValue(0);
  });
  afterEach(() => hourly.mockRestore());

  it('is given the very snapshot the totals were sampled from, and the time of that sample', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    snapshots.mockResolvedValue(snapshot);
    await sample();
    expect(hourly).toHaveBeenCalledTimes(1);
    expect(hourly).toHaveBeenCalledWith(snapshot, T0);
    // One read of the snapshot serves both, so they can never come from two different ones.
    expect(snapshots).toHaveBeenCalledTimes(1);
  });

  it('is given a partial snapshot too (it decides itself to write nothing), and null when the snapshot cannot be built', async () => {
    const partial = await snapshotOf({ native: true, hip3: false });
    snapshots.mockResolvedValue(partial);
    await sample();
    snapshots.mockRejectedValue(new Error('boom'));
    await sample();
    expect(hourly.mock.calls.map(([given]) => given)).toEqual([partial, null]);
  });
});

describe('the fees sample', () => {
  beforeEach(async () => snapshots.mockResolvedValue(await snapshotOf({ native: true, hip3: true })));

  it('carries the HIP-3 fees from the universe copy and the time of the read, and costs no provider call', async () => {
    await sample();
    expect(writtenFor(METRIC.TOTAL_FEES_24H)).toEqual([
      { time: new Date(HOUR), value: 4_500_000, meta: { feesSpot: 1_000_000, feesPerpUsdc: 3_500_000, hip3Fees24h: 140_170.25, sampledAt: T0 } },
    ]);
    // The one read of the provider is the fees read the loop already made (and the active users one).
    expect(mockTotalFees).toHaveBeenCalledTimes(1);
  });

  it('leaves the HIP-3 part out, not 0, when a live market has no figure or the copy is gone', async () => {
    mockUniverse.mockResolvedValue({ markets: [universeMarket('xyz:A', 100_000), universeMarket('xyz:B', null)] });
    await sample();
    mockUniverse.mockResolvedValue(null);
    jest.setSystemTime(T0 + 5 * 60_000);
    await sample();
    mockUniverse.mockRejectedValue(new Error('redis down'));
    jest.setSystemTime(T0 + 10 * 60_000);
    await sample();
    const metas = writtenFor(METRIC.TOTAL_FEES_24H).map((w) => w.meta);
    expect(metas).toHaveLength(3);
    for (const meta of metas) expect(meta).not.toHaveProperty('hip3Fees24h');
    expect(metas[2].sampledAt).toBe(T0 + 10 * 60_000);
  });
});

describe('the stored samples', () => {
  const client = MetricsSnapshotClient.getInstance();

  it('reads them oldest first, as numbers', async () => {
    mockFindMany.mockResolvedValueOnce([{ time: new Date(HOUR), value: '12.5', meta: null }]);
    expect(await client.readHistory(METRIC.ACTIVE_USERS_24H, 24)).toEqual([{ time: HOUR, value: 12.5, meta: null }]);
  });

  it('tells a read that failed from a table with no sample: `readHistory` throws, `getHistory` stays an empty list', async () => {
    mockFindMany.mockRejectedValue(new Error('no connection'));
    await expect(client.readHistory(METRIC.ACTIVE_USERS_24H, 24)).rejects.toThrow('no connection');
    expect(await client.getHistory(METRIC.ACTIVE_USERS_24H, 24)).toEqual([]);
    mockFindMany.mockReset().mockResolvedValue([]);
    expect(await client.readHistory(METRIC.ACTIVE_USERS_24H, 24)).toEqual([]);
  });
});
