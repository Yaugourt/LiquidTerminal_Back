/**
 * The series of the Open interest history: parallel arrays, the gaps after the first figure, the coverage, an
 * empty or young table, a market listed late, a perimeter with no market, and the states of the answer.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: { getInstance: () => ({ getUniverse: () => { throw new Error('the default source must not be used'); } }) },
  HIP3_LIVE_MAX_AGE_MS: 100_000,
}));

import { OI_HISTORY_TTL_S } from '../../../src/constants/perps.oi';
import { oiSeriesSchema, perpsOiHistorySchema } from '../../../src/contracts/perps/oi';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import { buildOiHistory, buildSeries, marketPoints, scopePoints, type HourPoint } from '../../../src/services/perps/perps.oi-history';
import { lastClosedHour, windowStart } from '../../../src/services/perps/perps.market-hourly';
import { HOUR_MS, OI_AT, TO_HOUR, fullSnapshot, groupHoursOf, marketHoursOf, syntheticTable } from '../../fixtures/perps/oi-inputs';

const LAST = TO_HOUR - HOUR_MS;
const point = (hourMs: number, oiUsd: number | null, over: Partial<HourPoint> = {}): HourPoint => ({ hourMs, oiUsd, volumeUsd: 1, oiUnits: null, markets: 3, ...over });
const hoursBack = (n: number): number => LAST - n * HOUR_MS;

describe('the window', () => {
  it('ends with the latest closed hour, never the one in progress', () => {
    expect(lastClosedHour(OI_AT)).toBe(LAST);
    expect(lastClosedHour(TO_HOUR)).toBe(LAST);
    expect(lastClosedHour(TO_HOUR - 1)).toBe(LAST - HOUR_MS);
    expect(windowStart(LAST, 24)).toBe(LAST - 23 * HOUR_MS);
  });
});

describe('buildSeries', () => {
  it('lays a covered window out as parallel arrays, oldest first, with no gap', () => {
    const points = Array.from({ length: 24 }, (_, i) => point(hoursBack(23 - i), 1_000 + i));
    const series = oiSeriesSchema.parse(buildSeries(points, LAST, 24, true));
    expect(series.times).toHaveLength(24);
    expect(series.times[0]).toBe(hoursBack(23));
    expect(series.times[23]).toBe(LAST);
    expect(series.times.every((time, i) => i === 0 || time - series.times[i - 1] === HOUR_MS)).toBe(true);
    expect(series.oiUsd[23]).toBe(1_023);
    expect([series.gaps, series.coverage]).toEqual([[], { firstHourMs: hoursBack(23), lastHourMs: LAST, hours: 24, present: 24, missingHours: 0 }]);
    expect(series.markets).toEqual(Array(24).fill(3));
    expect(series.oiUnits).toBeNull();
  });

  it('puts null, never 0 or the neighbour, in an hour with no figure, and lists the gap with its first and last hour', () => {
    const points = Array.from({ length: 12 }, (_, i) => point(hoursBack(11 - i), 500)).filter((p) => ![hoursBack(8), hoursBack(7), hoursBack(3)].includes(p.hourMs));
    const series = buildSeries(points, LAST, 12, true);
    expect(series.oiUsd[3]).toBeNull();
    expect(series.oiUsd[4]).toBeNull();
    expect(series.oiUsd[8]).toBeNull();
    expect(series.gaps).toEqual([
      { fromMs: hoursBack(8), toMs: hoursBack(7) },
      { fromMs: hoursBack(3), toMs: hoursBack(3) },
    ]);
    expect(series.coverage).toMatchObject({ present: 9, missingHours: 3, firstHourMs: hoursBack(11), lastHourMs: LAST });
    // A missing hour counts no market.
    expect(series.markets![3]).toBe(0);
  });

  it('does not call the hours before the table started a gap, and says where it starts', () => {
    const points = [point(hoursBack(2), 10), point(hoursBack(1), 11), point(LAST, 12)];
    const series = buildSeries(points, LAST, 168, true);
    expect(series.oiUsd.slice(0, 165).every((value) => value === null)).toBe(true);
    expect(series.gaps).toEqual([]);
    expect(series.coverage).toEqual({ firstHourMs: hoursBack(2), lastHourMs: LAST, hours: 168, present: 3, missingHours: 0 });
  });

  it('has a gap at the end too, when the latest hours are missing', () => {
    const series = buildSeries([point(hoursBack(5), 1), point(hoursBack(4), 1)], LAST, 6, true);
    expect(series.gaps).toEqual([{ fromMs: hoursBack(3), toMs: LAST }]);
    expect(series.coverage).toMatchObject({ lastHourMs: hoursBack(4), missingHours: 4 });
  });

  it('is all null with no firstHourMs for an empty table, and ignores the hour in progress and hours before the window', () => {
    const empty = buildSeries([], LAST, 24, true);
    expect(empty.oiUsd.every((value) => value === null)).toBe(true);
    expect(empty.coverage).toEqual({ firstHourMs: null, lastHourMs: null, hours: 24, present: 0, missingHours: 0 });
    expect(empty.gaps).toEqual([]);
    const outside = buildSeries([point(TO_HOUR, 5), point(hoursBack(24), 5)], LAST, 24, true);
    expect(outside.coverage.present).toBe(0);
  });

  it('counts a row with no open interest as missing, and rounds sums of cents to cents', () => {
    const series = buildSeries([point(LAST, null), point(hoursBack(1), 5_723_451_234.560001, { volumeUsd: 0.1 + 0.2 })], LAST, 2, true);
    expect(series.oiUsd).toEqual([5_723_451_234.56, null]);
    expect(series.volumeUsd[0]).toBe(0.3);
    expect(series.coverage.present).toBe(1);
  });

  it('keeps one market\'s units, and has no market count for it', () => {
    const series = buildSeries([point(LAST, 100, { oiUnits: 2.5, markets: null })], LAST, 1, false);
    expect(series.oiUnits).toEqual([2.5]);
    expect(series.markets).toBeNull();
  });
});

describe('the points', () => {
  it('take a perimeter from the sums of its hour, a perimeter with no market that hour has no figure', () => {
    const rows = groupHoursOf(
      [
        { market: 'BTC', dex: '', hourMs: LAST, oiUsd: 10, volume24hUsd: 100, oiUnits: 1, markPx: 10 },
        { market: 'xyz:A', dex: 'xyz', hourMs: LAST, oiUsd: 5, volume24hUsd: 50, oiUnits: 1, markPx: 5 },
        { market: 'BTC', dex: '', hourMs: hoursBack(1), oiUsd: 9, volume24hUsd: 90, oiUnits: 1, markPx: 9 },
      ],
      hoursBack(1),
      LAST
    );
    const all = scopePoints(rows, 'all');
    expect(all.map((p) => [p.oiUsd, p.markets])).toEqual([[9, 1], [15, 2]]);
    expect(scopePoints(rows, 'hip3').map((p) => p.oiUsd)).toEqual([null, 5]);
    expect(scopePoints(rows, 'native').map((p) => p.volumeUsd)).toEqual([90, 100]);
  });

  it('take a market from its own rows, with units', () => {
    const rows = marketHoursOf([{ market: 'BTC', dex: '', hourMs: LAST, oiUsd: 10, volume24hUsd: 100, oiUnits: 2, markPx: 5 }], 'BTC', LAST, LAST);
    expect(marketPoints(rows)).toEqual([{ hourMs: LAST, oiUsd: 10, volumeUsd: 100, oiUnits: 2, markets: null }]);
  });
});

describe('the answer', () => {
  const copyOf = (points: HourPoint[], hours: number, computedAt = OI_AT) => ({ computedAt, toHourMs: LAST, series: buildSeries(points, LAST, hours, true) });
  const full = (hours: number): HourPoint[] => Array.from({ length: hours }, (_, i) => point(hoursBack(hours - 1 - i), 1_000));

  it('is ok when the window is covered, with the copy\'s time as the read time', () => {
    const answer = perpsOiHistorySchema.parse(buildOiHistory(copyOf(full(24), 24), { scope: 'all' }, 24, OI_AT + 60_000));
    expect(answer).toMatchObject({ updatedAt: OI_AT, scope: 'all', market: null, hours: 24 });
    expect(answer.series).toMatchObject({ status: 'ok', readAt: OI_AT, source: ['liquidterminal'], reasons: [] });
  });

  it('is partial, warming, when the window starts before the table does', () => {
    const answer = buildOiHistory(copyOf(full(30), 168), { scope: 'native' }, 168, OI_AT);
    expect(answer.series).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.OI_HISTORY_WARMING] });
    expect(answer.series.data!.coverage.firstHourMs).toBe(hoursBack(29));
  });

  it('is partial, with the gaps, when hours are missing after the first', () => {
    const points = full(24).filter((p) => p.hourMs !== hoursBack(10));
    const answer = buildOiHistory(copyOf(points, 24), { market: 'xyz:SOXL' }, 24, OI_AT);
    expect(answer).toMatchObject({ scope: null, market: 'xyz:SOXL' });
    expect(answer.series).toMatchObject({ status: 'partial', reasons: [PERPS_REASON.OI_HISTORY_GAPS] });
  });

  it('is unavailable, warming, with no data at all for an empty table', () => {
    const answer = buildOiHistory(copyOf([], 168), { scope: 'hip3' }, 168, OI_AT);
    expect(answer.series).toMatchObject({ status: 'unavailable', data: null, reasons: [PERPS_REASON.OI_HISTORY_WARMING] });
    perpsOiHistorySchema.parse(answer);
  });

  it('is stale once the copy is older than two of its periods, and says so; partial wins when there is a gap too', () => {
    const ttlMs = OI_HISTORY_TTL_S[24] * 1000;
    const stale = buildOiHistory(copyOf(full(24), 24), { scope: 'all' }, 24, OI_AT + 2 * ttlMs + 1);
    expect(stale.series).toMatchObject({ status: 'stale', reasons: [PERPS_REASON.OI_HISTORY_STALE] });
    expect(buildOiHistory(copyOf(full(24), 24), { scope: 'all' }, 24, OI_AT + 2 * ttlMs).series.status).toBe('ok');
    const both = buildOiHistory(copyOf(full(24).slice(2), 24), { scope: 'all' }, 24, OI_AT + 3 * ttlMs);
    expect(both.series.status).toBe('partial');
    expect(both.series.reasons).toEqual(expect.arrayContaining([PERPS_REASON.OI_HISTORY_STALE, PERPS_REASON.OI_HISTORY_WARMING]));
  });
});

describe('on the recorded reading with a synthetic table', () => {
  it('sums the markets of each perimeter per hour, the three perimeters agree, and an outage of the sampler is a gap of all of them', async () => {
    const snapshot = await fullSnapshot();
    const blackout = [hoursBack(40), hoursBack(39), hoursBack(38)];
    const table = syntheticTable(snapshot, { days: 8, blackout });
    const groups = groupHoursOf(table, windowStart(LAST, 168), LAST);
    const all = buildSeries(scopePoints(groups, 'all'), LAST, 168, true);
    const native = buildSeries(scopePoints(groups, 'native'), LAST, 168, true);
    const hip3 = buildSeries(scopePoints(groups, 'hip3'), LAST, 168, true);
    expect(all.gaps).toEqual([{ fromMs: hoursBack(40), toMs: hoursBack(38) }]);
    expect(native.gaps).toEqual(all.gaps);
    expect(hip3.gaps).toEqual(all.gaps);
    for (let i = 0; i < 168; i++) {
      if (all.oiUsd[i] === null) continue;
      expect((native.oiUsd[i] as number) + (hip3.oiUsd[i] as number)).toBeCloseTo(all.oiUsd[i] as number, 1);
    }
    // A market listed three days ago has no figure before, and that is not a gap.
    const late = syntheticTable(snapshot, { days: 8, listedFromHour: { 'xyz:SOXL': hoursBack(72) } });
    const own = buildSeries(marketPoints(marketHoursOf(late, 'xyz:SOXL', windowStart(LAST, 168), LAST)), LAST, 168, false);
    expect(own.coverage.firstHourMs).toBeGreaterThanOrEqual(hoursBack(72));
    expect(own.oiUnits!.filter((value) => value !== null).length).toBe(own.coverage.present);
  });
});
