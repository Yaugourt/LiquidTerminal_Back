/**
 * The hourly table of the Perpetuals markets without a database: what a snapshot turns into
 * (a whole and `ok` one writes every market, any other writes nothing), how the hour rolls over,
 * what a later sample of the same hour carries, that a missing figure stays null and a missing hour
 * stays missing, the retention run, and the bookkeeping of missing hours.
 */
import { HOUR_MS } from '../../../src/services/perps/perps.history';
import { hourStartOf, marketHourBatch, missingHourRanges, type MarketHourBatch } from '../../../src/services/perps/perps.market-hourly';
import { PerpsMarketHourlyService, type MarketHourlyDeps } from '../../../src/services/perps/perps.market-hourly.service';
import { PerpsSnapshotService, type PerpsSnapshot } from '../../../src/services/perps/perps.snapshot.service';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import type { MarketRow } from '../../../src/contracts/perps/market-rows';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));

const T0 = Date.UTC(2026, 11, 8, 9, 41, 0);
const HOUR = Date.UTC(2026, 11, 8, 9);
const DAY = 24 * HOUR_MS;

/** The real `get`, kept so a snapshot is built the way production builds it. */
const realGet = PerpsSnapshotService.prototype.get;

/** A snapshot read at `now`, with each copy present or not and `agedMs` older than the limit allows when stale. */
async function snapshotOf(copies: { native: boolean; hip3: boolean }, now: number = T0, ageMs = 1_500): Promise<PerpsSnapshot> {
  const service = new PerpsSnapshotService({
    readNative: async () => (copies.native ? { contexts: FULL_NATIVE, at: now - ageMs } : null),
    readHip3: async () => (copies.hip3 ? { ...FULL_HIP3, readAt: now - 40_000, liveAt: now - Math.min(ageMs, 12_000) } : null),
    now: () => now,
  });
  return (await realGet.call(service)) as PerpsSnapshot;
}

/** The snapshot with its rows replaced: the rows are plain data, the rest of the snapshot is what production built. */
const withRows = (snapshot: PerpsSnapshot, rows: MarketRow[]): PerpsSnapshot => ({ ...snapshot, perps: { ...snapshot.perps, rows } });
const rowOf = (snapshot: PerpsSnapshot, id: string): MarketRow => snapshot.perps.rows.find((row) => row.id === id) as MarketRow;

describe('marketHourBatch', () => {
  it('turns a whole and ok snapshot into one sample per market, in the hour of the sample', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    expect(snapshot.status).toBe('ok');
    const { batch, skipped, dropped } = marketHourBatch(snapshot, T0);

    expect(skipped).toBeNull();
    expect(dropped).toBe(0);
    expect(batch?.hourStart).toBe(HOUR);
    expect(batch?.sampledAt).toBe(T0);
    expect(batch?.rows).toHaveLength(snapshot.perps.rows.length);

    const btc = rowOf(snapshot, 'BTC');
    expect(batch?.rows.find((row) => row.market === 'BTC')).toEqual({
      market: 'BTC',
      dex: '',
      markPx: btc.markPx,
      oiUnits: (btc.oiUsd as number) / (btc.markPx as number),
      oiUsd: btc.oiUsd,
      volume24hUsd: btc.volume24hUsd,
      fundingSampled: btc.fundingRate,
    });
    // A HIP-3 market carries its DEX, so a group sum needs no parsing of the id.
    const hip3 = snapshot.perps.rows.find((row) => row.dex !== null) as MarketRow;
    expect(batch?.rows.find((row) => row.market === hip3.id)?.dex).toBe(hip3.dex);
  });

  it('writes nothing from a partial snapshot (a source has no copy): the hour stays a missing hour', async () => {
    const result = marketHourBatch(await snapshotOf({ native: true, hip3: false }), T0);
    expect(result.batch).toBeNull();
    expect(result.skipped).toMatch(/no copy/);
    expect(marketHourBatch(await snapshotOf({ native: false, hip3: true }), T0).batch).toBeNull();
  });

  it('writes nothing from a stale snapshot, nor when there is no snapshot', async () => {
    const stale = await snapshotOf({ native: true, hip3: true }, T0, 10 * 60_000);
    expect(stale.status).toBe('stale');
    const result = marketHourBatch(stale, T0);
    expect(result.batch).toBeNull();
    expect(result.skipped).toMatch(/stale/);
    expect(marketHourBatch(null, T0)).toEqual({ batch: null, skipped: 'no snapshot', dropped: 0 });
  });

  it('moves to the next hour at the hour, to the second', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    expect(marketHourBatch(snapshot, HOUR + HOUR_MS - 1).batch?.hourStart).toBe(HOUR);
    expect(marketHourBatch(snapshot, HOUR + HOUR_MS).batch?.hourStart).toBe(HOUR + HOUR_MS);
    expect(hourStartOf(HOUR)).toBe(HOUR);
  });

  it('keeps a missing figure null, never 0, and a true zero 0', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    const btc = rowOf(snapshot, 'BTC');
    const eth = rowOf(snapshot, 'ETH');
    const rows = [
      { ...btc, oiUsd: null, fundingRate: null },
      { ...eth, volume24hUsd: 0, fundingRate: 0 },
    ];
    const sampled = marketHourBatch(withRows(snapshot, rows), T0).batch?.rows ?? [];
    expect(sampled.find((row) => row.market === 'BTC')).toMatchObject({ oiUsd: null, oiUnits: null, fundingSampled: null, markPx: btc.markPx });
    expect(sampled.find((row) => row.market === 'ETH')).toMatchObject({ volume24hUsd: 0, fundingSampled: 0 });
  });

  it('has no open interest in units without a mark price, and none for a mark of 0', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    const btc = rowOf(snapshot, 'BTC');
    const sampled = marketHourBatch(withRows(snapshot, [{ ...btc, markPx: null }, { ...rowOf(snapshot, 'ETH'), markPx: 0 }]), T0).batch?.rows ?? [];
    expect(sampled.map((row) => row.oiUnits)).toEqual([null, null]);
  });

  it('leaves out a market with no figure at all, so an empty row never counts as present', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    const empty: MarketRow = { ...rowOf(snapshot, 'BTC'), id: 'EMPTY', name: 'EMPTY', markPx: null, oiUsd: null, volume24hUsd: null, fundingRate: null };
    const sampled = marketHourBatch(withRows(snapshot, [empty, rowOf(snapshot, 'ETH')]), T0).batch?.rows ?? [];
    expect(sampled.map((row) => row.market)).toEqual(['ETH']);
    expect(marketHourBatch(withRows(snapshot, [empty]), T0)).toMatchObject({ batch: null, skipped: expect.stringMatching(/no market with a figure/) });
  });

  it('follows the markets of each snapshot: one that appears is sampled, one that is gone is not, no row is made up for it', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    const btc = rowOf(snapshot, 'BTC');
    const eth = rowOf(snapshot, 'ETH');
    const fresh: MarketRow = { ...btc, id: 'xyz:NEW', name: 'NEW', dex: 'xyz' };
    const before = marketHourBatch(withRows(snapshot, [btc, eth]), T0).batch?.rows.map((row) => row.market);
    const after = marketHourBatch(withRows(snapshot, [btc, fresh]), T0 + 5 * 60_000).batch?.rows.map((row) => row.market);
    expect(before).toEqual(['BTC', 'ETH']);
    expect(after).toEqual(['BTC', 'xyz:NEW']);
  });

  it('counts a market whose id or DEX does not fit its column, instead of failing the whole batch, and keeps the last of a repeated id', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    const btc = rowOf(snapshot, 'BTC');
    const rows: MarketRow[] = [
      { ...btc, id: 'x'.repeat(41) },
      { ...btc, id: 'xyz:LONGDEX', dex: 'd'.repeat(17) },
      { ...btc, volume24hUsd: 1 },
      { ...btc, volume24hUsd: 2 },
    ];
    const result = marketHourBatch(withRows(snapshot, rows), T0);
    expect(result.dropped).toBe(2);
    expect(result.batch?.rows).toHaveLength(1);
    expect(result.batch?.rows[0].volume24hUsd).toBe(2);
  });
});

describe('PerpsMarketHourlyService.sample', () => {
  let batches: MarketHourBatch[];
  let upsertHour: jest.Mock;
  let service: PerpsMarketHourlyService;
  const deps = (over: Partial<MarketHourlyDeps> = {}): MarketHourlyDeps => ({
    repository: { upsertHour: (batch: MarketHourBatch) => upsertHour(batch), deleteOlderThan: jest.fn() },
    lock: async (_key, _ttl, fn) => {
      await fn();
      return true;
    },
    now: () => T0,
    ...over,
  });

  beforeEach(() => {
    delete process.env.PERPS_MARKET_HOURLY_ENABLED;
    batches = [];
    upsertHour = jest.fn(async (batch: MarketHourBatch) => {
      batches.push(batch);
      return batch.rows.length;
    });
    (logDeduplicator.warn as jest.Mock).mockClear();
    service = new PerpsMarketHourlyService(deps());
  });

  it('writes the whole snapshot in one statement and says how many rows', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    expect(await service.sample(snapshot, T0)).toBe(snapshot.perps.rows.length);
    expect(upsertHour).toHaveBeenCalledTimes(1);
  });

  it('writes nothing from a partial snapshot or none, and adds no log line: the metrics loop already says why, once an hour', async () => {
    const partial = await snapshotOf({ native: true, hip3: false });
    expect(await service.sample(partial, T0)).toBe(0);
    await service.sample(partial, T0 + 5 * 60_000);
    await service.sample(null, T0 + 10 * 60_000);
    expect(upsertHour).not.toHaveBeenCalled();
    expect(logDeduplicator.warn).not.toHaveBeenCalled();
  });

  it('says once an hour when a whole snapshot has no market with a figure', async () => {
    const snapshot = await snapshotOf({ native: true, hip3: true });
    const nothing = withRows(snapshot, []);
    await service.sample(nothing, T0);
    await service.sample(nothing, T0 + 5 * 60_000);
    expect(upsertHour).not.toHaveBeenCalled();
    expect((logDeduplicator.warn as jest.Mock).mock.calls.filter(([message]) => /not sampled/.test(message))).toHaveLength(1);
    await service.sample(nothing, T0 + HOUR_MS);
    expect((logDeduplicator.warn as jest.Mock).mock.calls.filter(([message]) => /not sampled/.test(message))).toHaveLength(2);
  });

  it('does not copy the previous hour into an hour with no good snapshot', async () => {
    const good = await snapshotOf({ native: true, hip3: true });
    await service.sample(good, T0);
    await service.sample(await snapshotOf({ native: true, hip3: false }), T0 + HOUR_MS);
    expect(batches.map((batch) => batch.hourStart)).toEqual([HOUR]);
  });

  it('carries the later sample of the same hour whole: same hour, later time, the figures of that snapshot', async () => {
    const first = await snapshotOf({ native: true, hip3: true });
    const btc = rowOf(first, 'BTC');
    const later = withRows(first, first.perps.rows.map((row) => (row.id === 'BTC' ? { ...btc, oiUsd: null, volume24hUsd: (btc.volume24hUsd as number) + 1 } : row)));
    await service.sample(first, T0);
    await service.sample(later, T0 + 14 * 60_000);

    expect(batches.map((batch) => [batch.hourStart, batch.sampledAt])).toEqual([[HOUR, T0], [HOUR, T0 + 14 * 60_000]]);
    // The later sample's null is written as null: the row is one moment, never a mix of two.
    expect(batches[1].rows.find((row) => row.market === 'BTC')).toMatchObject({ oiUsd: null, oiUnits: null, volume24hUsd: (btc.volume24hUsd as number) + 1 });
  });

  it('writes nothing when the switch is off', async () => {
    process.env.PERPS_MARKET_HOURLY_ENABLED = 'false';
    expect(await service.sample(await snapshotOf({ native: true, hip3: true }), T0)).toBe(0);
    expect(upsertHour).not.toHaveBeenCalled();
  });

  it('never throws when the database does, and tries again with the next sample', async () => {
    upsertHour.mockRejectedValueOnce(new Error('connection refused'));
    const snapshot = await snapshotOf({ native: true, hip3: true });
    await expect(service.sample(snapshot, T0)).resolves.toBe(0);
    expect(logDeduplicator.warn).toHaveBeenCalledWith(expect.stringMatching(/not written/), { error: 'connection refused' });
    await expect(service.sample(snapshot, T0 + 5 * 60_000)).resolves.toBe(snapshot.perps.rows.length);
  });
});

describe('PerpsMarketHourlyService.runRetention', () => {
  const NOW = Date.UTC(2026, 11, 8, 9, 41, 7);
  let deleteOlderThan: jest.Mock;
  let lockHeld: boolean;
  const make = (): PerpsMarketHourlyService =>
    new PerpsMarketHourlyService({
      repository: { upsertHour: jest.fn(), deleteOlderThan: (...args: [number, number]) => deleteOlderThan(...args) },
      lock: async (_key, _ttl, fn) => {
        if (lockHeld) return false;
        await fn();
        return true;
      },
      now: () => NOW,
    });

  beforeEach(() => {
    delete process.env.PERPS_MARKET_HOURLY_ENABLED;
    lockHeld = false;
    deleteOlderThan = jest.fn();
    (logDeduplicator.warn as jest.Mock).mockClear();
  });

  it('deletes what is older than 400 days, in batches of 10,000, until a batch is short', async () => {
    deleteOlderThan.mockResolvedValueOnce(10_000).mockResolvedValueOnce(10_000).mockResolvedValueOnce(2_500);
    expect(await make().runRetention()).toBe(22_500);
    expect(deleteOlderThan).toHaveBeenCalledTimes(3);
    // The cut is a whole hour, 400 days before the current hour.
    expect(deleteOlderThan).toHaveBeenCalledWith(hourStartOf(NOW) - 400 * DAY, 10_000);
  });

  it('does one cheap statement when there is nothing to delete', async () => {
    deleteOlderThan.mockResolvedValue(0);
    expect(await make().runRetention()).toBe(0);
    expect(deleteOlderThan).toHaveBeenCalledTimes(1);
  });

  it('does nothing when another instance holds the lock, or the switch is off', async () => {
    lockHeld = true;
    expect(await make().runRetention()).toBe(0);
    lockHeld = false;
    process.env.PERPS_MARKET_HOURLY_ENABLED = 'false';
    expect(await make().runRetention()).toBe(0);
    expect(deleteOlderThan).not.toHaveBeenCalled();
  });

  it('stops at its bound of batches, and never throws when the database fails', async () => {
    deleteOlderThan.mockResolvedValue(10_000);
    expect(await make().runRetention()).toBe(10_000 * 1_000);
    expect(deleteOlderThan).toHaveBeenCalledTimes(1_000);

    deleteOlderThan.mockReset().mockResolvedValueOnce(10_000).mockRejectedValueOnce(new Error('statement timeout'));
    await expect(make().runRetention()).resolves.toBe(10_000);
    expect(logDeduplicator.warn).toHaveBeenCalledWith(expect.stringMatching(/retention run failed/), { deleted: 10_000, error: 'statement timeout' });
  });
});

describe('PerpsMarketHourlyService.startPolling', () => {
  beforeEach(() => {
    delete process.env.PERPS_MARKET_HOURLY_ENABLED;
    jest.useFakeTimers({ now: T0 });
  });
  afterEach(() => jest.useRealTimers());

  it('runs the retention after 10 minutes, then every day, and stops when told to', async () => {
    const deleteOlderThan = jest.fn().mockResolvedValue(0);
    const service = new PerpsMarketHourlyService({
      repository: { upsertHour: jest.fn(), deleteOlderThan },
      lock: async (_key, _ttl, fn) => {
        await fn();
        return true;
      },
      now: Date.now,
    });
    service.startPolling();
    service.startPolling();
    await jest.advanceTimersByTimeAsync(9 * 60_000);
    expect(deleteOlderThan).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2 * 60_000);
    expect(deleteOlderThan).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(DAY);
    expect(deleteOlderThan).toHaveBeenCalledTimes(2);
    service.stopPolling();
    await jest.advanceTimersByTimeAsync(2 * DAY);
    expect(deleteOlderThan).toHaveBeenCalledTimes(2);
  });

  it('starts nothing when the switch is off', async () => {
    process.env.PERPS_MARKET_HOURLY_ENABLED = 'false';
    const deleteOlderThan = jest.fn();
    const service = new PerpsMarketHourlyService({ repository: { upsertHour: jest.fn(), deleteOlderThan }, lock: jest.fn(), now: Date.now });
    service.startPolling();
    await jest.advanceTimersByTimeAsync(2 * DAY);
    expect(deleteOlderThan).not.toHaveBeenCalled();
  });
});

describe('missingHourRanges', () => {
  const h = (n: number): number => HOUR + n * HOUR_MS;
  const hours = (...ns: number[]): number[] => ns.map(h);

  it('has no gap when every hour of the window is there, ends included', () => {
    expect(missingHourRanges(hours(0, 1, 2, 3, 4), h(0), h(4))).toEqual([]);
  });

  it('names a gap at the start', () => {
    expect(missingHourRanges(hours(2, 3, 4), h(0), h(4))).toEqual([{ fromMs: h(0), toMs: h(1) }]);
  });

  it('names a gap in the middle, and two apart as two', () => {
    expect(missingHourRanges(hours(0, 3, 4, 7), h(0), h(7))).toEqual([
      { fromMs: h(1), toMs: h(2) },
      { fromMs: h(5), toMs: h(6) },
    ]);
    expect(missingHourRanges(hours(0, 2), h(0), h(2))).toEqual([{ fromMs: h(1), toMs: h(1) }]);
  });

  it('names a gap at the end', () => {
    expect(missingHourRanges(hours(0, 1), h(0), h(4))).toEqual([{ fromMs: h(2), toMs: h(4) }]);
  });

  it('is one run when the whole window is missing, whatever is stored outside it', () => {
    expect(missingHourRanges([], h(0), h(5))).toEqual([{ fromMs: h(0), toMs: h(5) }]);
    expect(missingHourRanges(hours(-3, -1, 6, 9), h(0), h(5))).toEqual([{ fromMs: h(0), toMs: h(5) }]);
  });

  it('ignores an hour stored twice or out of order', () => {
    expect(missingHourRanges(hours(3, 1, 1, 0, 3), h(0), h(3))).toEqual([{ fromMs: h(2), toMs: h(2) }]);
  });

  it('rounds the window inwards to whole hours: a half hour at either end is not an hour', () => {
    expect(missingHourRanges(hours(1), h(0) + 30 * 60_000, h(2) + 30 * 60_000)).toEqual([{ fromMs: h(2), toMs: h(2) }]);
    expect(missingHourRanges([], h(0) + 1, h(0) + HOUR_MS - 1)).toEqual([]);
    expect(missingHourRanges([], h(3), h(1))).toEqual([]);
  });

  it('reads a window of a year as fast as a short one', () => {
    const year = 365 * 24;
    const present = Array.from({ length: year }, (_, i) => h(i)).filter((_, i) => i % 100 !== 0);
    expect(missingHourRanges(present, h(0), h(year - 1))).toHaveLength(Math.ceil(year / 100));
  });
});
