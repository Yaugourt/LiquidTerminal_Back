/**
 * The blocks of the overview, built from a snapshot and a liquidation read:
 * the figures against the rows module's, every combination of missing inputs
 * against the contract, null never turned into 0.
 */
import { BLOCK_NOT_BUILT_YET, perpsOverviewSchema, type PerpsOverview } from '../../../src/contracts/perps/overview';
import { buildRevenue, sampleOf24hAgo, DAY_MS, HOUR_MS, REVENUE_STALE_AFTER_MS } from '../../../src/services/perps/perps.history';
import type { HistoryRead } from '../../../src/services/perps/perps.history.service';
import { feesMeta, growing, hourlyRows } from '../../fixtures/perps/history-inputs';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildOverview, hasData } from '../../../src/services/perps/perps.overview';
import { toLiquidations, type LiquidationsRead } from '../../../src/services/perps/perps.liquidations';
import { PerpsSnapshotService, type PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { FUNDING_FLOOR_USD, PRICE_MOVE_FLOOR_USD } from '../../../src/services/perps/perps.rows';
import { STATS_AT, chartResult, statsResult } from '../../fixtures/perps/liquidations-inputs';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/services/liquidations/liquidations.historical-stats.service', () => ({ HistoricalStatsService: {} }));
jest.mock('../../../src/services/liquidations/liquidations.historical-chart.service', () => ({ HistoricalChartService: {} }));

const NOW = STATS_AT + 30_000;

async function snapshotOf(copies: { native: boolean; hip3: boolean }, hip3Age = 12_000): Promise<PerpsSnapshot | null> {
  return new PerpsSnapshotService({
    readNative: async () => (copies.native ? { contexts: FULL_NATIVE, at: NOW - 1_500 } : null),
    readHip3: async () => (copies.hip3 ? { ...FULL_HIP3, readAt: NOW - 40_000, liveAt: NOW - hip3Age } : null),
    now: () => NOW,
  }).get();
}

const liquidationRead = (overrides: Partial<LiquidationsRead> = {}): LiquidationsRead => ({
  data: toLiquidations(statsResult(), chartResult()),
  readAt: STATS_AT,
  reasons: [],
  status: 'ok',
  ...overrides,
});

const NOT_BUILT = ['categories', 'orderCost', 'twapFlow'] as const;
const BUCKET = Math.floor(NOW / HOUR_MS) * HOUR_MS;

/** A month of fees samples and a day and a half of the Overview's own, ending now; the moment each was read follows `now`. */
function historyRead(overrides: { volumeUsd?: number; oiUsd?: number; hip3Fees24h?: number; ageMs?: number } = {}, now = NOW): HistoryRead {
  const fees = hourlyRows({
    from: BUCKET - 33 * DAY_MS,
    to: Math.floor(now / HOUR_MS) * HOUR_MS,
    value: growing(4_000_000),
    meta: (at) => ({ ...feesMeta(at), ...(overrides.hip3Fees24h === undefined ? {} : { hip3Fees24h: overrides.hip3Fees24h }) }),
  });
  const series = (base: number) => hourlyRows({ from: BUCKET - 30 * HOUR_MS, to: Math.floor(now / HOUR_MS) * HOUR_MS, value: () => base });
  return {
    yesterday: { volumeUsd: sampleOf24hAgo(series(overrides.volumeUsd ?? 1), now), oiUsd: sampleOf24hAgo(series(overrides.oiUsd ?? 1), now) },
    revenue: buildRevenue(fees, now),
  };
}
const roundTrip = (overview: PerpsOverview): unknown => JSON.parse(JSON.stringify(overview));

describe('the full overview', () => {
  let overview: PerpsOverview;
  let snapshot: PerpsSnapshot;
  beforeAll(async () => {
    snapshot = (await snapshotOf({ native: true, hip3: true })) as PerpsSnapshot;
    overview = buildOverview(snapshot, liquidationRead(), NOW);
  });

  it('passes its contract', () => {
    expect(perpsOverviewSchema.safeParse(roundTrip(overview)).error).toBeUndefined();
  });

  it('carries the snapshot ids, so it is the same snapshot as /perps/markets', () => {
    expect(overview.seq).toBe(snapshot.seq);
    expect(overview.updatedAt).toBe(snapshot.updatedAt);
  });

  it('gives the ribbon the totals, splits and shares of the rows module, and null where nothing feeds it yet', () => {
    const ribbon = overview.ribbon.data;
    expect(ribbon?.volumeUsd).toMatchObject({ total: snapshot.perps.totals.volumeUsd.total, native: snapshot.perps.totals.volumeUsd.native, hip3: snapshot.perps.totals.volumeUsd.hip3 });
    expect((ribbon?.volumeUsd.shares.native as number) * 100).toBeCloseTo(66.49, 2);
    expect((ribbon?.oiUsd.shares.hip3 as number) * 100).toBeCloseTo(42.87, 2);
    expect(ribbon?.markets).toMatchObject({ total: 354, native: 179, hip3: 175 });
    expect(ribbon?.volumeUsd.vsYesterday).toBeNull();
    expect(ribbon?.oiUsd.vsYesterday).toBeNull();
    expect(ribbon?.twap).toBeNull();
    expect(ribbon?.liquidations?.long.count).toBe(1_822);
    expect(overview.ribbon).toMatchObject({ status: 'ok', reasons: [], source: ['hyperliquid', 'liquidterminal'], readAt: STATS_AT });
  });

  it('gives the price moves, 24 h only, with their floor', () => {
    const moves = overview.moves.data;
    expect(moves?.floorUsd).toBe(PRICE_MOVE_FLOOR_USD);
    expect(moves).toMatchObject({ up: 13, down: 149, flat: 0 });
    expect(moves?.all.markets).toBe(162);
    expect(moves?.gainers.map((row) => row.id)).toEqual(['VVV', 'xyz:NATGAS', 'BLUR', 'xyz:CL', 'xyz:TTWO']);
    expect(moves?.gainers.every((row) => row.chg7d === null)).toBe(true);
    expect(overview.moves.readAt).toBe(snapshot.readAt);
  });

  it('gives the funding headline through wstats, the lists, their floor and the next full hour', () => {
    const funding = overview.funding.data;
    expect(funding?.floorUsd).toBe(FUNDING_FLOOR_USD);
    expect(funding?.all.stats).toEqual(snapshot.perps.funding.all.stats);
    expect(funding?.all.stats.headKind).not.toBeNull();
    expect(funding?.highest).toHaveLength(5);
    expect(funding?.lowest).toHaveLength(5);
    expect(funding?.nextPaymentAt).toBe(Math.ceil((NOW + 1) / 3_600_000) * 3_600_000);
    expect(funding?.nextPaymentAt).toBeGreaterThan(NOW);
    expect((funding?.nextPaymentAt ?? 0) - NOW).toBeLessThanOrEqual(3_600_000);
  });

  it('pays the funding at the next hour even exactly on the hour', () => {
    const onTheHour = Math.floor(NOW / 3_600_000) * 3_600_000;
    expect(buildOverview(snapshot, null, onTheHour).funding.data?.nextPaymentAt).toBe(onTheHour + 3_600_000);
  });

  it('gives the ten largest markets by volume and by open interest, with no cap and no 7 d change', () => {
    const largest = overview.largest.data;
    expect(largest?.byVolume.rows).toHaveLength(10);
    expect(largest?.byOi.rows).toHaveLength(10);
    expect(largest?.byVolume.rows.every((row) => row.capUsedPct === null && row.chg7d === null)).toBe(true);
    expect(largest?.byVolume.share).toBeCloseTo(0.8397, 3);
  });

  it('gives the DEX sums, the halted DEX and the halted markets', () => {
    const dexes = overview.dexes.data;
    expect(dexes?.byDex[0].dex).toBe('native');
    expect(dexes?.hip3.markets).toBe(175);
    expect(dexes?.all).toMatchObject({ markets: 354, volumeUsd: snapshot.perps.totals.volumeUsd.total });
    expect(dexes?.haltedDexes).toEqual([...(dexes?.haltedDexes ?? [])].sort());
    expect(dexes?.haltedDexes).toHaveLength(6);
    expect(dexes?.haltedMarkets).toBe(158);
    expect(dexes?.activeDexes).toBe((dexes?.byDex.length ?? 0) - 1);
  });

  it('gives the liquidations block the figures of the stats, with the unsided events apart', () => {
    expect(overview.liquidations).toMatchObject({ status: 'ok', source: ['liquidterminal'], readAt: STATS_AT, reasons: [] });
    expect(overview.liquidations.data?.unsided.count).toBe(289);
    expect(overview.liquidations.data?.buckets).toHaveLength(48);
  });

  it.each(NOT_BUILT)('has the later block %s as unavailable with one named reason', (name) => {
    expect(overview[name]).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [BLOCK_NOT_BUILT_YET], data: null });
  });
});

describe('every combination of missing inputs', () => {
  const snapshots = [
    ['both copies', { native: true, hip3: true }],
    ['no HIP-3 copy', { native: true, hip3: false }],
    ['no native copy', { native: false, hip3: true }],
    ['no copy', { native: false, hip3: false }],
  ] as const;
  const reads = [
    ['liquidations ok', () => liquidationRead()],
    ['no histogram', () => liquidationRead({ data: toLiquidations(statsResult(), null), reasons: [PERPS_REASON.LIQUIDATIONS_CHART_NO_DATA], status: 'partial' })],
    ['stale liquidations', () => liquidationRead({ status: 'stale', reasons: [PERPS_REASON.LIQUIDATIONS_STALE] })],
    ['no liquidations', () => null],
  ] as const;

  const combinations = snapshots.flatMap(([snapshotName, copies]) => reads.map(([readName, read]) => ({ name: `${snapshotName}, ${readName}`, copies, read })));

  it.each(combinations)('passes the contract: $name', async ({ copies, read }) => {
    const overview = buildOverview(await snapshotOf(copies), read(), NOW);
    expect(perpsOverviewSchema.safeParse(roundTrip(overview)).error).toBeUndefined();
    // data is null exactly when a block is unavailable, whatever the combination.
    for (const b of [overview.ribbon, overview.moves, overview.funding, overview.largest, overview.dexes, overview.liquidations, overview.revenue]) {
      expect(b.data === null).toBe(b.status === 'unavailable');
    }
  });

  const histories = [
    ['full history', () => historyRead({ hip3Fees24h: 140_170.25 })],
    ['no sample of the Overview yet', () => ({ ...historyRead(), yesterday: { volumeUsd: null, oiUsd: null } })],
    ['no fees sample', () => ({ ...historyRead(), revenue: null })],
    ['stale fees sample', () => historyRead({}, NOW - 2 * HOUR_MS)],
    ['no history', () => null],
  ] as const;

  it.each(snapshots.flatMap(([snapshotName, copies]) => histories.map(([historyName, history]) => ({ name: `${snapshotName}, ${historyName}`, copies, history }))))(
    'passes the contract with the history read: $name',
    async ({ copies, history }) => {
      const overview = buildOverview(await snapshotOf(copies), liquidationRead(), NOW, history());
      expect(perpsOverviewSchema.safeParse(roundTrip(overview)).error).toBeUndefined();
    }
  );

  it('serves native figures only, with null shares and the reason, when the HIP-3 copy is missing', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: false });
    const overview = buildOverview(snapshot, liquidationRead(), NOW);
    for (const b of [overview.moves, overview.funding, overview.largest, overview.dexes]) {
      expect(b.status).toBe('partial');
      expect(b.reasons).toEqual([PERPS_REASON.HIP3_NO_COPY]);
      expect(b.readAt).toBe(NOW - 1_500);
    }
    const ribbon = overview.ribbon.data;
    expect(ribbon?.volumeUsd.shares).toEqual({ native: null, hip3: null });
    expect(ribbon?.oiUsd.shares).toEqual({ native: null, hip3: null });
    expect(ribbon?.markets.shares).toEqual({ native: null, hip3: null });
    expect(ribbon?.volumeUsd.hip3).toBeNull();
    expect(ribbon?.volumeUsd.total).toBeNull();
    expect(ribbon?.volumeUsd.native).toEqual(snapshot?.perps.totals.volumeUsd.native);
    expect(ribbon?.markets).toMatchObject({ total: null, native: 179, hip3: null });
    expect(overview.moves.data?.hip3).toBeNull();
    expect(overview.moves.data?.native?.markets).toBe(69);
    expect(overview.funding.data?.hip3).toBeNull();
    expect(overview.dexes.data).toMatchObject({ haltedDexes: null, haltedMarkets: null, activeDexes: null, all: { volumeUsd: null, markets: null } });
    expect(overview.dexes.data?.hip3).toEqual({ volumeUsd: null, oiUsd: null, markets: null });
    // The liquidations are not touched by a missing market copy.
    expect(overview.liquidations.status).toBe('ok');
  });

  it('serves the HIP-3 figures only, with the reason, when the native copy is missing', async () => {
    const overview = buildOverview(await snapshotOf({ native: false, hip3: true }), liquidationRead(), NOW);
    expect(overview.moves).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.NATIVE_NO_COPY] });
    expect(overview.moves.data?.native).toBeNull();
    expect(overview.moves.data?.hip3?.markets).toBe(93);
    expect(overview.ribbon.data?.markets).toMatchObject({ total: null, native: null, hip3: 175 });
  });

  it('makes the liquidation block and the liquidation part of the ribbon unavailable when our database is down, and serves the rest', async () => {
    const overview = buildOverview(await snapshotOf({ native: true, hip3: true }), null, NOW);
    expect(overview.liquidations).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.LIQUIDATIONS_NO_DATA], data: null });
    expect(overview.ribbon).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.LIQUIDATIONS_NO_DATA] });
    expect(overview.ribbon.data?.liquidations).toBeNull();
    expect(overview.ribbon.data?.volumeUsd.total).not.toBeNull();
    expect(overview.ribbon.readAt).toBe(NOW - 12_000);
    expect(overview.moves.status).toBe('ok');
    expect(hasData(overview)).toBe(true);
  });

  it('serves the liquidations alone, with a null seq, when there is no market copy', async () => {
    const overview = buildOverview(null, liquidationRead(), NOW);
    expect(overview.seq).toBeNull();
    expect(overview.updatedAt).toBe(NOW);
    for (const b of [overview.moves, overview.funding, overview.largest, overview.dexes]) {
      expect(b).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.NATIVE_NO_COPY, PERPS_REASON.HIP3_NO_COPY], data: null });
    }
    expect(overview.liquidations.status).toBe('ok');
    expect(overview.ribbon.status).toBe('partial');
    expect(overview.ribbon.source).toEqual(['liquidterminal']);
    expect(overview.ribbon.data?.volumeUsd).toEqual({ total: null, native: null, hip3: null, shares: { native: null, hip3: null }, vsYesterday: null, vsYesterdayAt: null });
    expect(overview.ribbon.data?.liquidations?.short.count).toBe(2_392);
    expect(hasData(overview)).toBe(true);
  });

  it('serves the revenue alone when it is the only thing there is', () => {
    const overview = buildOverview(null, null, NOW, historyRead());
    expect(overview.revenue.status).toBe('ok');
    expect(hasData(overview)).toBe(true);
  });

  it('has no data at all with no market copy and no liquidations', () => {
    const overview = buildOverview(null, null, NOW);
    expect(hasData(overview)).toBe(false);
    expect(overview.ribbon.status).toBe('unavailable');
    expect(perpsOverviewSchema.safeParse(roundTrip(overview)).error).toBeUndefined();
  });

  it('marks a block stale, not partial, when every input is there and one is old', async () => {
    const overview = buildOverview(await snapshotOf({ native: true, hip3: true }, 120_000), liquidationRead(), NOW);
    expect(overview.moves).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.HIP3_STALE], readAt: NOW - 120_000 });
    expect(overview.ribbon.status).toBe('stale');
    expect(overview.liquidations.status).toBe('ok');
  });

  it('takes the oldest read time of the inputs of the ribbon, and says stale liquidations in the ribbon', async () => {
    const overview = buildOverview(await snapshotOf({ native: true, hip3: true }), liquidationRead({ status: 'stale', readAt: STATS_AT - 200_000, reasons: [PERPS_REASON.LIQUIDATIONS_STALE] }), NOW);
    expect(overview.ribbon).toMatchObject({ status: 'stale', readAt: STATS_AT - 200_000, reasons: [PERPS_REASON.LIQUIDATIONS_STALE] });
    expect(overview.liquidations.status).toBe('stale');
  });

  it('never turns an unknown figure into 0: every `hip3` and `shares` entry of a native-only overview is null', async () => {
    const overview = buildOverview(await snapshotOf({ native: true, hip3: false }), null, NOW);
    const found: unknown[] = [];
    const walk = (value: unknown, key: string): void => {
      if (key === 'hip3' && !(value !== null && typeof value === 'object' && 'volumeUsd' in value)) found.push(value);
      if (key === 'shares' && value !== null && typeof value === 'object') found.push(...Object.values(value));
      if (value !== null && typeof value === 'object') Object.entries(value).forEach(([k, v]) => walk(v, k));
    };
    walk({ ribbon: overview.ribbon.data, moves: overview.moves.data, funding: overview.funding.data, dexes: overview.dexes.data }, '');
    expect(found.length).toBeGreaterThan(8);
    expect(found.every((value) => value === null)).toBe(true);
  });

  it('names a HIP-3 market that has only the indexer\'s reference as coming from the indexer too', async () => {
    const hip3 = { ...FULL_HIP3, markets: FULL_HIP3.markets.map((market, i) => (i === 0 ? { ...market, live: null, reference: { markPx: 1, oraclePx: 1, fundingRate: 0, openInterest: 1, volume24hUsd: 1, fees24hUsd: 0, trades24h: 0, totalVolumeUsd: 0, totalFeesUsd: 0, updatedAt: NOW, readAt: NOW } } : market)) };
    const snapshot = await new PerpsSnapshotService({
      readNative: async () => ({ contexts: FULL_NATIVE, at: NOW }),
      readHip3: async () => ({ ...hip3, readAt: NOW, liveAt: NOW }),
      now: () => NOW,
    }).get();
    expect(buildOverview(snapshot, null, NOW).moves.source).toEqual(['hyperliquid', 'hypedexer']);
  });
});

describe('vs yesterday', () => {
  it('compares each total of the ribbon with the sample of the same series 24 h before, and says when that was read', async () => {
    const snapshot = (await snapshotOf({ native: true, hip3: true })) as PerpsSnapshot;
    const totals = snapshot.perps.totals;
    const history = historyRead({ volumeUsd: (totals.volumeUsd.total as number) / 2, oiUsd: (totals.oiUsd.total as number) * 1.25 });
    const ribbon = buildOverview(snapshot, liquidationRead(), NOW, history).ribbon.data;
    expect(ribbon?.volumeUsd.vsYesterday).toBeCloseTo(1, 12);
    expect(ribbon?.oiUsd.vsYesterday).toBeCloseTo(-0.2, 12);
    expect(ribbon?.volumeUsd.vsYesterdayAt).toBe(history.yesterday.volumeUsd?.at);
    expect(Math.abs((ribbon?.volumeUsd.vsYesterdayAt as number) - (NOW - DAY_MS))).toBeLessThanOrEqual(30 * 60_000);
  });

  it('is null, with no time, in the first 24 hours of the series, and the ribbon is as ok as before', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    const history: HistoryRead = { ...historyRead(), yesterday: { volumeUsd: null, oiUsd: null } };
    const overview = buildOverview(snapshot, liquidationRead(), NOW, history);
    expect(overview.ribbon.status).toBe('ok');
    expect(overview.ribbon.data?.volumeUsd).toMatchObject({ vsYesterday: null, vsYesterdayAt: null });
    expect(overview.ribbon.data?.oiUsd).toMatchObject({ vsYesterday: null, vsYesterdayAt: null });
    expect(buildOverview(snapshot, liquidationRead(), NOW).ribbon.data?.oiUsd.vsYesterday).toBeNull();
  });

  it('is null when the total of now is not whole, however good the sample: a native-only total against a whole one is a fake drop', async () => {
    const overview = buildOverview(await snapshotOf({ native: true, hip3: false }), liquidationRead(), NOW, historyRead());
    expect(overview.ribbon.data?.volumeUsd).toMatchObject({ total: null, vsYesterday: null, vsYesterdayAt: null });
    expect(overview.ribbon.data?.oiUsd).toMatchObject({ total: null, vsYesterday: null, vsYesterdayAt: null });
  });
});

describe('the revenue block', () => {
  it('is the stored fees samples, from the data indexer through our database, with the time of the last one', async () => {
    const history = historyRead({ hip3Fees24h: 140_170.25 });
    const overview = buildOverview(await snapshotOf({ native: true, hip3: true }), liquidationRead(), NOW, history);
    expect(overview.revenue).toMatchObject({ status: 'ok', reasons: [], source: ['hypedexer', 'liquidterminal'], readAt: history.revenue?.readAt });
    expect(overview.revenue.data?.daily).toHaveLength(30);
    expect(overview.revenue.data?.hip3Usd).toBe(140_170.25);
    expect(overview.revenue.data?.nativePerpUsd).toBeNull();
  });

  it('is stale once the latest sample is older than three sampling periods, and keeps its figures', async () => {
    const history = historyRead({}, NOW - 2 * HOUR_MS);
    const age = NOW - (history.revenue?.measuredAt as number);
    expect(age).toBeGreaterThan(REVENUE_STALE_AFTER_MS);
    const overview = buildOverview(await snapshotOf({ native: true, hip3: true }), liquidationRead(), NOW, history);
    expect(overview.revenue).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.REVENUE_STALE] });
    expect(overview.revenue.data?.fees24hUsd).toBeGreaterThan(0);
  });

  it('is unavailable with its reason, and the rest of the page untouched, when there is no fees sample', async () => {
    const overview = buildOverview(await snapshotOf({ native: true, hip3: true }), liquidationRead(), NOW, { ...historyRead(), revenue: null });
    expect(overview.revenue).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [PERPS_REASON.REVENUE_NO_DATA], data: null });
    expect(overview.ribbon.status).toBe('ok');
    expect(buildOverview(null, null, NOW).revenue.reasons).toEqual([PERPS_REASON.REVENUE_NO_DATA]);
  });
});
