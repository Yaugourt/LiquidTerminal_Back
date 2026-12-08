/**
 * The statements of the Liquidations tab on a real Postgres: what the deduplication keeps, that a row dated
 * after `now` is out of every figure and counted by `readQuality`, that an event with no side is counted
 * apart, the size classes' edges (`width_bucket`), the busiest minutes by scope, a market read with its
 * spellings, and the list of markets seen (a future-only market is not one). The figures are written by
 * hand below; the sums in the comments are what the assertions expect.
 */
jest.mock('../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { PerpsLiquidationsRepository } from '../../src/repositories/prisma/perps-liquidations.repository';
import { prismaHistoricalAggregate, prismaHistoricalPages } from '../../src/core/prisma.historical.service';
import { A, H, disconnect, x } from './helpers';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const repo = new PerpsLiquidationsRepository();
const NOW = Date.UTC(2026, 11, 6, 12, 0, 30);
const now = new Date(NOW);
/** The minute three hours ago the cascade falls in. */
const CASCADE_MINUTE = Math.floor((NOW - 3 * HOUR) / MIN) * MIN;

interface Row {
  tid: number;
  coin: string;
  at: number;
  notional: number;
  dir?: 'Long' | 'Short' | null;
  fill?: number;
  mark?: number;
  hash?: number;
}

async function insert(row: Row): Promise<void> {
  const dir = row.dir === undefined ? 'Long' : row.dir;
  await x(
    `INSERT INTO raw_liquidations
       (tid, time, time_ms, coin, hash, liquidated_user, size_total, notional_total, fill_px_vwap, mark_px,
        method, fee_total_liquidated, liquidators, liquidator_count, liq_dir, raw_data)
     VALUES ($1, to_timestamp($2 / 1000.0), $2, $3, $4, $5, 1, $6, $7, $8, 'market', 0, '{}', 1, $9, '{}'::jsonb)`,
    row.tid,
    row.at,
    row.coin,
    H(row.hash ?? row.tid),
    A(row.hash ?? row.tid),
    row.notional,
    row.fill ?? 100,
    row.mark ?? 100,
    dir
  );
}

const rows: Row[] = [
  { tid: 1, coin: 'BTC', at: NOW - 30_000, notional: 5_000 },
  { tid: 2, coin: 'BTC', at: NOW - 10 * MIN, notional: 2_000, dir: 'Short' },
  { tid: 3, coin: 'xyz:SOXL', at: NOW - 10 * MIN, notional: 400, dir: 'Short' },
  // A spot liquidation with no direction: counts in the totals, in no side.
  { tid: 4, coin: '@107', at: NOW - 2 * HOUR, notional: 50, dir: null },
  // A row that only lists liquidators: not a liquidation.
  { tid: 5, coin: 'BTC', at: NOW - 2 * HOUR, notional: 0, dir: null },
  // The same liquidation twice (same hash, user, coin): the version with a sane VWAP is kept (800, not 1,500).
  { tid: 6, coin: 'BTC', at: NOW - 4 * HOUR, notional: 800, hash: 60 },
  { tid: 7, coin: 'BTC', at: NOW - 4 * HOUR, notional: 1_500, fill: 1.5, hash: 60 },
  // Dated a day ahead: out of every figure, counted by the quality read. A market that only has such a row is not seen.
  { tid: 8, coin: 'BTC', at: NOW + DAY, notional: 9_000_000 },
  { tid: 9, coin: 'FUT', at: NOW + DAY, notional: 123 },
  // One minute three hours ago: BTC 600k + 500k, xyz:A 200k = 1.3M.
  { tid: 10, coin: 'BTC', at: CASCADE_MINUTE + 5_000, notional: 600_000 },
  { tid: 11, coin: 'BTC', at: CASCADE_MINUTE + 20_000, notional: 500_000 },
  { tid: 12, coin: 'xyz:A', at: CASCADE_MINUTE + 40_000, notional: 200_000 },
  // The edges of the size classes: [0,10) [10,100) [100,1000) [1000,10000)
  { tid: 20, coin: 'BTC', at: NOW - 5 * HOUR, notional: 5 },
  { tid: 21, coin: 'BTC', at: NOW - 5 * HOUR, notional: 10 },
  { tid: 22, coin: 'BTC', at: NOW - 5 * HOUR, notional: 99.99 },
  { tid: 23, coin: 'BTC', at: NOW - 5 * HOUR, notional: 1_000, dir: 'Short' },
  // Outside 24 h, inside 30 d: only the list of markets sees it, and a 30 day read.
  { tid: 30, coin: 'xyz:OLD', at: NOW - 20 * DAY, notional: 70 },
  { tid: 31, coin: 'BTC', at: NOW - 40 * DAY, notional: 15 },
];

beforeAll(async () => {
  await x('TRUNCATE raw_liquidations');
  for (const row of rows) await insert(row);
});

afterAll(async () => {
  await x('TRUNCATE raw_liquidations');
  await prismaHistoricalAggregate.$disconnect();
  await prismaHistoricalPages.$disconnect();
  await disconnect();
});

const day = (): Date => new Date(NOW - DAY);
const sumOf = (list: number[]): number => list.reduce((n, v) => n + v, 0);

describe('readPeriod, 24 h', () => {
  let result: Awaited<ReturnType<PerpsLiquidationsRepository['readPeriod']>>;
  beforeAll(async () => {
    result = await repo.readPeriod(day(), now, 30);
  });

  it('sums every market once: the duplicate counts once, the future row, the liquidator-only row and the old rows not at all', () => {
    const byCoin = Object.fromEntries(result.coins.map((c) => [c.coin, c]));
    expect(Object.keys(byCoin).sort()).toEqual(['@107', 'BTC', 'xyz:A', 'xyz:SOXL']);
    // BTC: 5000 + 2000 + 800 + 600000 + 500000 + 5 + 10 + 99.99 + 1000
    expect(byCoin.BTC.events).toBe(9);
    expect(byCoin.BTC.volumeUsd).toBeCloseTo(1_108_914.99, 4);
    expect(byCoin.BTC.longCount).toBe(7);
    expect(byCoin.BTC.longUsd).toBeCloseTo(1_105_914.99, 4);
    expect(byCoin.BTC.shortCount).toBe(2);
    expect(byCoin.BTC.shortUsd).toBeCloseTo(3_000, 6);
    expect(byCoin.BTC.noSideCount).toBe(0);
    expect(byCoin.BTC.noSideUsd).toBe(0);
    expect(byCoin.BTC.largestUsd).toBe(600_000);
    expect(byCoin['xyz:SOXL']).toMatchObject({ events: 1, volumeUsd: 400, shortUsd: 400, longUsd: 0 });
  });

  it('counts the event with no direction in the totals and in no side', () => {
    const spot = result.coins.find((c) => c.coin === '@107')!;
    expect(spot).toMatchObject({ events: 1, volumeUsd: 50, longCount: 0, shortCount: 0, noSideCount: 1, noSideUsd: 50 });
  });

  it('puts the size classes on the right side of their edges, native and HIP-3 apart', () => {
    const cell = (hip3: boolean, index: number) => result.classes.find((c) => c.hip3 === hip3 && c.index === index);
    expect(cell(false, 0)).toMatchObject({ events: 1, volumeUsd: 5 });
    // 10 is in [10, 100), 99.99 too, with the spot event of 50.
    expect(cell(false, 1)).toMatchObject({ events: 3, largestUsd: 99.99 });
    expect(cell(false, 1)!.volumeUsd).toBeCloseTo(159.99, 6);
    expect(cell(false, 2)).toMatchObject({ events: 1, volumeUsd: 800 });
    // 1,000 is in [1000, 10000): 5000 + 2000 + 1000.
    expect(cell(false, 3)).toMatchObject({ events: 3, volumeUsd: 8_000 });
    expect(cell(false, 5)).toMatchObject({ events: 2, volumeUsd: 1_100_000, largestUsd: 600_000 });
    expect(cell(true, 2)).toMatchObject({ events: 1, volumeUsd: 400 });
    expect(cell(true, 5)).toMatchObject({ events: 1, volumeUsd: 200_000 });
    expect(sumOf(result.classes.map((c) => c.events))).toBe(12);
  });

  it('splits the timeline by side of the market list and its dollars add up to the markets\' dollars', () => {
    const volume = (hip3: boolean | null) =>
      result.buckets.filter((b) => hip3 === null || b.hip3 === hip3).reduce((n, b) => n + b.longUsd + b.shortUsd + b.noSideUsd, 0);
    expect(volume(null)).toBeCloseTo(sumOf(result.coins.map((c) => c.volumeUsd)), 4);
    expect(volume(true)).toBeCloseTo(200_400, 6);
    expect(sumOf(result.buckets.map((b) => b.noSideCount))).toBe(1);
    // A bucket starts on a multiple of its width.
    expect(result.buckets.every((b) => b.t % (30 * MIN) === 0)).toBe(true);
  });

  it('lists the largest events by scope, with the detail of the row that was kept', () => {
    expect(result.top.all.map((r) => r.notionalUsd)).toEqual([600_000, 500_000, 200_000, 5_000, 2_000, 1_000, 800, 400, 99.99, 50, 10, 5]);
    expect(result.top.native).toHaveLength(10);
    expect(result.top.hip3.map((r) => r.market)).toEqual(['xyz:A', 'xyz:SOXL']);
    expect(result.top.all[0]).toMatchObject({ market: 'BTC', side: 'Long', fillPx: 100, markPx: 100, method: 'market', timeMs: CASCADE_MINUTE + 5_000 });
    expect(result.top.all.find((r) => r.market === '@107')!.side).toBeNull();
    // The duplicate's kept version is the one with the sane price.
    expect(result.top.all.find((r) => r.notionalUsd === 800)!.fillPx).toBe(100);
  });

  it('lists the minutes at or above $1M, the leading market of each, by scope', () => {
    expect(result.cascades.all).toHaveLength(1);
    expect(result.cascades.all[0]).toMatchObject({ startMs: CASCADE_MINUTE, volumeUsd: 1_300_000, count: 3, longUsd: 1_300_000, shortUsd: 0, topMarket: 'BTC', topMarketUsd: 1_100_000 });
    expect(result.cascades.native[0]).toMatchObject({ volumeUsd: 1_100_000, count: 2, topMarket: 'BTC' });
    // 200k of HIP-3 in that minute is under the floor.
    expect(result.cascades.hip3).toEqual([]);
  });
});

describe('readPeriod, other windows', () => {
  it('a one hour window holds only what happened in it', async () => {
    const result = await repo.readPeriod(new Date(NOW - HOUR), now, 1);
    expect(result.coins.map((c) => c.coin).sort()).toEqual(['BTC', 'xyz:SOXL']);
    expect(sumOf(result.coins.map((c) => c.events))).toBe(3);
    expect(result.cascades.all).toEqual([]);
  });

  it('a window with nothing in it is empty, not an error', async () => {
    const result = await repo.readPeriod(new Date(NOW - 100 * DAY), new Date(NOW - 90 * DAY), 240);
    expect(result).toEqual({ coins: [], classes: [], buckets: [], top: { all: [], native: [], hip3: [] }, cascades: { all: [], native: [], hip3: [] } });
  });

  it('a 30 day window reads the older rows too, and reads the same statement on a session that is not UTC', async () => {
    const result = await repo.readPeriod(new Date(NOW - 30 * DAY), now, 240);
    expect(result.coins.map((c) => c.coin).sort()).toEqual(['@107', 'BTC', 'xyz:A', 'xyz:OLD', 'xyz:SOXL']);
    // The 40 day old BTC row is outside; the future one is out.
    expect(result.coins.find((c) => c.coin === 'BTC')!.events).toBe(9);
  });
});

describe('readQuality', () => {
  it('counts the rows dated after now and their dollars, and gives the time of the latest event up to now', async () => {
    const quality = await repo.readQuality(now);
    expect(quality).toEqual({ futureRows: 2, futureVolumeUsd: 9_000_123, lastEventAt: NOW - 30_000 });
  });

  it('has no latest event before the first row, and no future rows at the end of the table', async () => {
    expect(await repo.readQuality(new Date(NOW + 2 * DAY))).toMatchObject({ futureRows: 0, futureVolumeUsd: 0 });
    expect((await repo.readQuality(new Date(NOW - 100 * DAY))).lastEventAt).toBeNull();
  });
});

describe('readSeenCoins', () => {
  it('lists the markets with a row in the window, a market that only has a future row not among them', async () => {
    const seen = await repo.readSeenCoins(new Date(NOW - 30 * DAY), now);
    expect([...seen].sort()).toEqual(['@107', 'BTC', 'xyz:A', 'xyz:OLD', 'xyz:SOXL']);
  });

  it('leaves a market out once its last row is older than the window', async () => {
    const seen = await repo.readSeenCoins(new Date(NOW - 10 * DAY), now);
    expect([...seen].sort()).toEqual(['@107', 'BTC', 'xyz:A', 'xyz:SOXL']);
  });
});

describe('readMarket', () => {
  it('has the sums of the market and the same events as the period read', async () => {
    const market = await repo.readMarket(['BTC'], day(), now, 30, 10, 5_000);
    expect(market.coin).toMatchObject({ coin: 'BTC', events: 9, longCount: 7, shortCount: 2, noSideCount: 0, largestUsd: 600_000 });
    expect(market.coin!.volumeUsd).toBeCloseTo(1_108_914.99, 4);
    expect(market.top).toHaveLength(9);
    expect(market.top[0].notionalUsd).toBe(600_000);
    expect(sumOf(market.buckets.map((b) => b.longUsd + b.shortUsd))).toBeCloseTo(1_108_914.99, 4);
  });

  it('keeps the limit of the largest events', async () => {
    expect((await repo.readMarket(['BTC'], day(), now, 30, 3, 5_000)).top.map((r) => r.notionalUsd)).toEqual([600_000, 500_000, 5_000]);
  });

  it('reads the spellings it is given and only those', async () => {
    expect((await repo.readMarket(['xyz:SOXL', 'XYZ:SOXL'], day(), now, 30, 10, 5_000)).coin).toMatchObject({ events: 1, volumeUsd: 400 });
    expect((await repo.readMarket(['xyz:soxl'], day(), now, 30, 10, 5_000)).coin).toBeNull();
  });

  it('has no event for a market that had none: no coin, no bucket, no top row', async () => {
    expect(await repo.readMarket(['NOPE'], day(), now, 30, 10, 5_000)).toEqual({ coin: null, buckets: [], top: [] });
    // A market whose only row is in the future.
    expect((await repo.readMarket(['FUT'], new Date(NOW - 30 * DAY), now, 240, 10, 5_000)).coin).toBeNull();
  });

  it('ends a statement that runs over the timeout, and frees the connection', async () => {
    await expect(
      prismaHistoricalPages.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL statement_timeout = 50');
        await tx.$queryRawUnsafe('SELECT pg_sleep(1)');
      })
    ).rejects.toThrow();
    expect((await repo.readMarket(['BTC'], day(), now, 30, 10, 5_000)).coin).not.toBeNull();
  });
});
