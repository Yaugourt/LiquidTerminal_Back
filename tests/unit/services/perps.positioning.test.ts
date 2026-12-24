/**
 * The figures of the Positioning tab, worked out from recorded inputs (the loop's reading of 2026-12-07, its two
 * top-trader lists, the hourly bias history) and from inputs made by hand where the case needs one.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { aggregateCopySchema, perpsPositioningMarketSchema, perpsPositioningSchema, perpsPositioningCoinSchema } from '../../../src/contracts/perps/positioning';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import {
  buildPositioning,
  buildPositioningCoin,
  buildPositioningCoinNotCovered,
  buildPositioningMarket,
  positioningCoins,
  positioningLastHour,
  positioningSeries,
  positioningTotals,
} from '../../../src/services/perps/perps.positioning';
import { fullSnapshot, handSnapshot, market } from '../../fixtures/perps/funding-inputs';
import { AGGREGATE, AGGREGATE_AT, HOUR_MS, MEMBERS, READ_HOUR, RECORDED_HOURS, hourWithCohort } from '../../fixtures/perps/positioning-inputs';

const NOW = AGGREGATE_AT + 30_000;

describe('the recorded reading', () => {
  it('is what the loop writes', () => {
    expect(aggregateCopySchema.safeParse(AGGREGATE).success).toBe(true);
  });
});

describe('totals', () => {
  const totals = positioningTotals(AGGREGATE);

  it('keeps the loop totals and adds the gross and the long share', () => {
    expect(totals.longNotional).toBe(AGGREGATE.totals.longNotional);
    expect(totals.shortNotional).toBe(AGGREGATE.totals.shortNotional);
    expect(totals.grossNotional).toBeCloseTo(AGGREGATE.totals.longNotional + AGGREGATE.totals.shortNotional, 2);
    expect(totals.longShare).toBeCloseTo(AGGREGATE.totals.longShare, 6);
  });

  it('counts positions, markets and the markets that have a history (three wallets or more)', () => {
    expect(totals.markets).toBe(177);
    expect(totals.marketsWithHistory).toBe(139);
    expect(totals.longPositions).toBe(AGGREGATE.coins.reduce((sum, coin) => sum + coin.longCount, 0));
    expect(totals.tradersScanned).toBe(80);
    expect(totals.cohortSize).toBe(80);
  });

  it('names the largest coin and the share of the ten largest', () => {
    const gross = (c: { longNotional: number; shortNotional: number }) => c.longNotional + c.shortNotional;
    const largest = [...AGGREGATE.coins].sort((a, b) => gross(b) - gross(a));
    expect(totals.top).toEqual({ coin: largest[0].coin, grossNotional: gross(largest[0]) });
    const share = largest.slice(0, 10).reduce((sum, c) => sum + gross(c), 0) / totals.grossNotional;
    expect(totals.top10Share).toBeCloseTo(share, 9);
    expect(totals.top10Share).toBeGreaterThan(0.5);
    expect(totals.perWallet).toBeCloseTo(totals.grossNotional / 80, 2);
  });

  it('gives nulls, not zeros, for an empty book', () => {
    const empty = positioningTotals({ ...AGGREGATE, coins: [], totals: { longNotional: 0, shortNotional: 0, netNotional: 0, longShare: 0 }, tradersScanned: 0, cohortSize: 0 });
    expect(empty).toMatchObject({ grossNotional: 0, longShare: null, top10Share: null, top: null, perWallet: null, markets: 0 });
  });
});

describe('coins and the share of the open interest', () => {
  it('orders by gross exposure and flags the coins with a history', async () => {
    const { rows, minTraders } = positioningCoins(AGGREGATE, await fullSnapshot());
    expect(minTraders).toBe(3);
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1].grossNotional).toBeGreaterThanOrEqual(rows[i].grossNotional);
    expect(rows.find((row) => row.coin === 'XTEN')?.hasHistory).toBe(false);
    expect(rows.find((row) => row.coin === 'BTC')?.hasHistory).toBe(true);
  });

  it('divides the long and the short notional by the open interest of the native market', async () => {
    const snapshot = await handSnapshot([market('BTC', { oi: 1_000_000 }), market('ETH', { oi: 0 }), market('xyz:BTC', { oi: 5 })]);
    const aggregate = { ...AGGREGATE, coins: AGGREGATE.coins.filter((coin) => ['BTC', 'ETH', 'SOL'].includes(coin.coin)) };
    const { rows, oiReadAt } = positioningCoins(aggregate, snapshot);
    const btc = rows.find((row) => row.coin === 'BTC');
    const raw = AGGREGATE.coins.find((coin) => coin.coin === 'BTC');
    const nativeOi = snapshot.perps.rows.find((row) => row.id === 'BTC')?.oiUsd ?? 0;
    const hip3Oi = snapshot.perps.rows.find((row) => row.id === 'xyz:BTC')?.oiUsd ?? 0;
    expect(nativeOi).toBeGreaterThan(0);
    expect(btc?.oiUsd).toBe(nativeOi);
    // The HIP-3 market of the same ticker is not the native one.
    expect(hip3Oi).not.toBe(nativeOi);
    expect(btc?.longShareOfOi).toBeCloseTo((raw?.longNotional ?? 0) / nativeOi, 9);
    expect(btc?.shortShareOfOi).toBeCloseTo((raw?.shortNotional ?? 0) / nativeOi, 9);
    expect(oiReadAt).toBe(snapshot.inputs.nativeAt);
  });

  it('is null (never 0, never Infinity) for a market with no open interest or not in the snapshot', async () => {
    const snapshot = await handSnapshot([market('ETH', { oi: 0 })]);
    const aggregate = { ...AGGREGATE, coins: AGGREGATE.coins.filter((coin) => ['ETH', 'SOL'].includes(coin.coin)) };
    const { rows } = positioningCoins(aggregate, snapshot);
    for (const row of rows) expect(row).toMatchObject({ longShareOfOi: null, shortShareOfOi: null });
    expect(rows.find((row) => row.coin === 'ETH')?.oiUsd).toBe(0);
    expect(rows.find((row) => row.coin === 'SOL')?.oiUsd).toBeNull();
  });

  it('is null everywhere without a snapshot', () => {
    const { rows, oiReadAt } = positioningCoins(AGGREGATE, null);
    expect(oiReadAt).toBeNull();
    expect(rows.every((row) => row.oiUsd === null && row.longShareOfOi === null)).toBe(true);
  });
});

describe('the window of the history', () => {
  it('ends with the hour in progress, except in its first two minutes', () => {
    const noon = Date.UTC(2026, 11, 7, 12, 0, 0);
    expect(positioningLastHour(noon + 3 * 60_000)).toBe(noon);
    expect(positioningLastHour(noon + 90_000)).toBe(noon - HOUR_MS);
    expect(positioningLastHour(noon + 59 * 60_000)).toBe(noon);
  });
});

describe('the hourly series', () => {
  it('lays the recorded hours on one axis, one entry per hour of the window', () => {
    const series = positioningSeries(RECORDED_HOURS, READ_HOUR, 24);
    expect(series.times).toHaveLength(24);
    expect(series.times[series.times.length - 1]).toBe(READ_HOUR);
    expect(series.times[1] - series.times[0]).toBe(HOUR_MS);
    expect(series.longShare.every((value) => value !== null)).toBe(true);
    expect(series.gaps).toEqual([]);
    expect(series.coverage).toMatchObject({ present: 24, missingHours: 0, hours: 24 });
  });

  it('leaves a missing hour null in every array and says where the gap is', () => {
    const hole = RECORDED_HOURS.filter((row) => row.hourMs !== READ_HOUR - 5 * HOUR_MS);
    const series = positioningSeries(hole, READ_HOUR, 24);
    const at = series.times.indexOf(READ_HOUR - 5 * HOUR_MS);
    for (const key of ['longNotional', 'shortNotional', 'netNotional', 'longShare', 'tradersScanned', 'cohortSize', 'entered', 'left'] as const) {
      expect(series[key]).toHaveLength(24);
    }
    expect(series.longNotional[at]).toBeNull();
    expect(series.longShare[at]).toBeNull();
    expect(series.longShare[at - 1]).not.toBeNull();
    expect(series.gaps).toEqual([{ fromMs: READ_HOUR - 5 * HOUR_MS, toMs: READ_HOUR - 5 * HOUR_MS }]);
    expect(series.coverage).toMatchObject({ present: 23, missingHours: 1 });
  });

  it('does not count the hours before the first stored one as gaps, and says where the table starts', () => {
    const young = RECORDED_HOURS.filter((row) => row.hourMs >= READ_HOUR - 10 * HOUR_MS);
    const series = positioningSeries(young, READ_HOUR, 24);
    expect(series.times).toHaveLength(24);
    expect(series.longShare.slice(0, 13).every((value) => value === null)).toBe(true);
    expect(series.gaps).toEqual([]);
    expect(series.coverage.firstHourMs).toBe(READ_HOUR - 10 * HOUR_MS);
  });

  it('summarises the long share over the hours that have a row', () => {
    const series = positioningSeries(RECORDED_HOURS, READ_HOUR, 24);
    const shares = RECORDED_HOURS.filter((row) => row.hourMs > READ_HOUR - 24 * HOUR_MS).map((row) => row.longShare);
    expect(series.summary).toMatchObject({ hours: 24, last: shares[shares.length - 1], first: shares[0] });
    expect(series.summary?.change).toBeCloseTo(shares[shares.length - 1] - shares[0], 12);
    expect(series.summary?.high.value).toBe(Math.max(...shares));
    expect(series.summary?.low.value).toBe(Math.min(...shares));
    expect(series.summary?.hoursAboveHalf).toBe(shares.filter((s) => s > 0.5).length);
  });

  it('has no summary and no coverage when nothing is stored', () => {
    const series = positioningSeries([], READ_HOUR, 24);
    expect(series.summary).toBeNull();
    expect(series.coverage).toMatchObject({ present: 0, firstHourMs: null });
    expect(series.longShare.every((value) => value === null)).toBe(true);
  });

  it('ignores a row outside the window', () => {
    const series = positioningSeries([hourWithCohort(READ_HOUR + HOUR_MS), hourWithCohort(READ_HOUR - 30 * HOUR_MS)], READ_HOUR, 24);
    expect(series.coverage.present).toBe(0);
  });

  it('reports the cohort size and its churn per hour where the cohort is stored', () => {
    const rows = [hourWithCohort(READ_HOUR - HOUR_MS, { cohortSize: 80, entered: null, left: null }), hourWithCohort(READ_HOUR, { cohortSize: 78, entered: 6, left: 8 })];
    const series = positioningSeries(rows, READ_HOUR, 24);
    expect(series.cohortSize.slice(-2)).toEqual([80, 78]);
    expect(series.entered.slice(-2)).toEqual([null, 6]);
    expect(series.left.slice(-2)).toEqual([null, 8]);
  });
});

describe('the answer', () => {
  const history = { computedAt: NOW - 5_000, toHourMs: READ_HOUR, rows: RECORDED_HOURS };

  it('has every block when every input is there, and validates against the contract', async () => {
    const answer = buildPositioning({ aggregate: AGGREGATE, members: MEMBERS, history, snapshot: await fullSnapshot() }, 24, NOW);
    expect(perpsPositioningSchema.safeParse(answer).success).toBe(true);
    expect(answer.updatedAt).toBe(AGGREGATE_AT);
    expect(answer.totals.status).toBe('ok');
    expect(answer.coins.status).toBe('ok');
    expect(answer.members.status).toBe('ok');
    expect(answer.history.status).toBe('ok');
    // The stored hours carry no cohort yet: the cohort block is partial, with the reason, and the size is still there.
    expect(answer.cohort.status).toBe('partial');
    expect(answer.cohort.reasons).toContain(PERPS_REASON.POSITIONING_COHORT_WARMING);
    expect(answer.cohort.data?.size).toBe(80);
    expect(answer.cohort.data?.churn).toBeNull();
    expect(answer.cohort.data?.onBothLists).toBe(1);
  });

  it('gives the cohort size and the churn of the latest hour that has both', () => {
    const rows = [...RECORDED_HOURS.slice(0, -2), hourWithCohort(READ_HOUR - HOUR_MS, { cohortSize: 80, entered: 5, left: 4 }), hourWithCohort(READ_HOUR, { cohortSize: 79, entered: null, left: null })];
    const answer = buildPositioning({ aggregate: AGGREGATE, members: MEMBERS, history: { ...history, rows }, snapshot: null }, 24, NOW);
    expect(answer.cohort.data?.churn).toEqual({ hourMs: READ_HOUR - HOUR_MS, size: 80, entered: 5, left: 4 });
    expect(answer.cohort.status).toBe('ok');
  });

  it('is partial on the coins block, with the reason, when the market snapshot is missing', () => {
    const answer = buildPositioning({ aggregate: AGGREGATE, members: MEMBERS, history, snapshot: null }, 24, NOW);
    expect(answer.coins.status).toBe('partial');
    expect(answer.coins.reasons).toContain(PERPS_REASON.NATIVE_NO_COPY);
    expect(answer.coins.data?.rows[0].longShareOfOi).toBeNull();
  });

  it('marks the book stale after two loop periods, and says which copy', () => {
    const answer = buildPositioning({ aggregate: AGGREGATE, members: MEMBERS, history, snapshot: null }, 24, AGGREGATE_AT + 5 * 60_000);
    expect(answer.totals.status).toBe('stale');
    expect(answer.totals.reasons).toContain(PERPS_REASON.POSITIONING_STALE);
    expect(answer.totals.data).not.toBeNull();
  });

  it('is unavailable per block, with the reason, and data null', () => {
    const answer = buildPositioning({ aggregate: null, members: null, history: null, snapshot: null }, 168, NOW);
    expect(perpsPositioningSchema.safeParse(answer).success).toBe(true);
    expect(answer.updatedAt).toBeNull();
    for (const key of ['totals', 'coins', 'cohort', 'members', 'history'] as const) {
      expect(answer[key].status).toBe('unavailable');
      expect(answer[key].data).toBeNull();
    }
    expect(answer.totals.reasons).toContain(PERPS_REASON.POSITIONING_NO_COPY);
    expect(answer.members.reasons).toContain(PERPS_REASON.POSITIONING_MEMBERS_NO_COPY);
    expect(answer.history.reasons).toContain(PERPS_REASON.POSITIONING_HISTORY_NO_COPY);
  });

  it('keeps the book when only the history is missing, and the history when only the book is', () => {
    const noHistory = buildPositioning({ aggregate: AGGREGATE, members: MEMBERS, history: null, snapshot: null }, 24, NOW);
    expect(noHistory.totals.status).toBe('ok');
    expect(noHistory.history.status).toBe('unavailable');
    const noBook = buildPositioning({ aggregate: null, members: null, history, snapshot: null }, 24, NOW);
    expect(noBook.totals.status).toBe('unavailable');
    expect(noBook.history.status).toBe('ok');
  });

  it('says the history is warming when the window has no stored hour (an empty table), and partial with the gaps when it has holes', () => {
    const empty = buildPositioning({ aggregate: AGGREGATE, members: MEMBERS, history: { ...history, rows: [] }, snapshot: null }, 24, NOW);
    expect(empty.history.status).toBe('unavailable');
    expect(empty.history.reasons).toContain(PERPS_REASON.POSITIONING_HISTORY_WARMING);
    const holes = buildPositioning({ aggregate: AGGREGATE, members: MEMBERS, history: { ...history, rows: RECORDED_HOURS.filter((row) => row.hourMs !== READ_HOUR - 3 * HOUR_MS) }, snapshot: null }, 24, NOW);
    expect(holes.history.status).toBe('partial');
    expect(holes.history.reasons).toContain(PERPS_REASON.POSITIONING_HISTORY_GAPS);
  });

  it('marks the history stale after two of its periods', () => {
    const old = buildPositioning({ aggregate: AGGREGATE, members: MEMBERS, history: { ...history, computedAt: NOW - 5 * 60_000 }, snapshot: null }, 24, NOW);
    expect(old.history.status).toBe('stale');
    expect(old.history.reasons).toContain(PERPS_REASON.POSITIONING_HISTORY_STALE);
  });
});

describe('one coin', () => {
  const hours = (n: number) => Array.from({ length: n }, (_, i) => ({ hourMs: READ_HOUR - (n - 1 - i) * HOUR_MS, longNotional: 300 + i, shortNotional: 100, longCount: 4, shortCount: 3, traderCount: 7 }));

  it('lays the hours on one axis, null where the cohort had fewer than three wallets', () => {
    const rows = hours(24).filter((row) => row.hourMs !== READ_HOUR - 2 * HOUR_MS);
    const answer = buildPositioningCoin({ computedAt: NOW, toHourMs: READ_HOUR, rows }, 'BTC', 24, NOW);
    expect(perpsPositioningCoinSchema.safeParse(answer).success).toBe(true);
    expect(answer.market).toBe('BTC');
    expect(answer.series.status).toBe('partial');
    const series = answer.series.data;
    expect(series?.times).toHaveLength(24);
    const at = series?.times.indexOf(READ_HOUR - 2 * HOUR_MS) ?? -1;
    expect(series?.longNotional[at]).toBeNull();
    expect(series?.traderCount[at]).toBeNull();
    expect(series?.netNotional[series.netNotional.length - 1]).toBe(323 - 100);
    expect(series?.longShare[series.longShare.length - 1]).toBeCloseTo(323 / 423, 9);
  });

  it('is unavailable, with data null, when no hour of the window has a row', () => {
    const answer = buildPositioningCoin({ computedAt: NOW, toHourMs: READ_HOUR, rows: [] }, 'BTC', 168, NOW);
    expect(answer.series.status).toBe('unavailable');
    expect(answer.series.data).toBeNull();
    expect(answer.series.reasons).toContain(PERPS_REASON.POSITIONING_HISTORY_WARMING);
  });

  it('says a HIP-3 market is not covered', () => {
    const answer = buildPositioningCoinNotCovered('xyz:SOXL', 168, NOW);
    expect(perpsPositioningCoinSchema.safeParse(answer).success).toBe(true);
    expect(answer.series.status).toBe('unavailable');
    expect(answer.series.reasons).toEqual([PERPS_REASON.POSITIONING_COIN_NOT_COVERED]);
  });
});

describe('one coin now', () => {
  it('is the coin\'s own row of the page with its rank by gross exposure, for every coin the cohort holds', async () => {
    const snapshot = await fullSnapshot();
    const { rows } = positioningCoins(AGGREGATE, snapshot);
    expect(rows.length).toBe(177);
    for (const [index, listed] of rows.entries()) {
      const answer = perpsPositioningMarketSchema.parse(JSON.parse(JSON.stringify(buildPositioningMarket(AGGREGATE, snapshot, listed.coin, NOW))));
      expect(answer.now.data).toMatchObject({ row: listed, rank: index + 1, coins: 177, tradersScanned: 80, cohortSize: 80, minTraders: 3 });
      expect(answer).toMatchObject({ market: listed.coin, updatedAt: AGGREGATE_AT });
    }
  });

  it('keeps the share of open interest of a coin, and the figures a trader count under the history minimum', async () => {
    const snapshot = await fullSnapshot();
    const btc = buildPositioningMarket(AGGREGATE, snapshot, 'BTC', NOW).now.data;
    expect(btc?.row?.longShareOfOi).not.toBeNull();
    expect(btc?.oiReadAt).toBe(snapshot.inputs.nativeAt);
    const thin = AGGREGATE.coins.find((coin) => coin.traderCount < 3)?.coin as string;
    expect(buildPositioningMarket(AGGREGATE, snapshot, thin, NOW).now.data?.row).toMatchObject({ coin: thin, hasHistory: false });
  });

  it('is ok, with the loop\'s reading time, and stale once the loop is older than two of its periods', async () => {
    const snapshot = await fullSnapshot();
    // The block is read at the oldest of its inputs: the loop's reading and the snapshot the open interest comes from.
    const oldest = Math.min(AGGREGATE_AT, snapshot.inputs.nativeAt as number);
    expect(buildPositioningMarket(AGGREGATE, snapshot, 'BTC', NOW).now).toMatchObject({ status: 'ok', readAt: oldest, reasons: [] });
    const old = buildPositioningMarket(AGGREGATE, snapshot, 'BTC', AGGREGATE_AT + 10 * 60_000).now;
    expect(old).toMatchObject({ status: 'stale', readAt: oldest });
    expect(old.reasons).toContain(PERPS_REASON.POSITIONING_STALE);
    expect(old.data?.row?.coin).toBe('BTC');
  });

  it('says a native coin the cohort holds nothing on has no row, as an answer (not a gap)', async () => {
    const snapshot = await fullSnapshot();
    const answer = buildPositioningMarket(AGGREGATE, snapshot, 'NOHOLDER', NOW).now;
    expect(answer).toMatchObject({ status: 'ok', data: { row: null, rank: null, coins: 177 } });
  });

  it('is partial, with no share of open interest, when the market snapshot is missing, and unavailable with no copy of the book', async () => {
    const without = buildPositioningMarket(AGGREGATE, null, 'BTC', NOW).now;
    expect(without.status).toBe('partial');
    expect(without.data?.row).toMatchObject({ coin: 'BTC', oiUsd: null, longShareOfOi: null });
    expect(without.data?.oiReadAt).toBeNull();
    const none = buildPositioningMarket(null, await fullSnapshot(), 'BTC', NOW);
    expect(none.now).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.POSITIONING_NO_COPY] });
    expect(none.updatedAt).toBeNull();
  });

  it('says a HIP-3 market is not covered', () => {
    const answer = buildPositioningMarket(AGGREGATE, null, 'xyz:SOXL', NOW);
    expect(perpsPositioningMarketSchema.safeParse(answer).success).toBe(true);
    expect(answer.now).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.POSITIONING_COIN_NOT_COVERED] });
  });
});
