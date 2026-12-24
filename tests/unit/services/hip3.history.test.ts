import { HIP3_HISTORY_ACTIVE_S, HIP3_HISTORY_ALL_MAX_DAYS } from '../../../src/constants/hip3';
import { hip3DexHistoryDataSchema, hip3HistoryDataSchema, hip3HistoryViewSchema } from '../../../src/contracts/hip3/history';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import type { DexHourSums } from '../../../src/repositories/prisma/perp-market-hourly.repository';
import { DAY_MS, HOUR_MS } from '../../../src/services/perps/perps.history';
import {
  HISTORY_STALE_AFTER_MS,
  buildDexHistoryData,
  buildHistoryData,
  buildHistoryView,
  dexHistoryBlock,
  historyBlock,
  historyDexInfos,
  historyWindow,
  sparkOf,
  utcDayStart,
  type HistoryCopy,
  type HistoryDexInfo,
} from '../../../src/services/hip3/hip3.history';

/*
 * The rules that make the history honest, on small hand-made rows of the hourly table: what stands for a day, what is
 * missing, what is incomplete. The same rules run again on a real Postgres in tests/db/hip3-history.dbtest.ts.
 */

const NOW = Date.UTC(2026, 11, 8, 14, 20); // 2026-12-08 14:20 UTC, the day in progress
const TODAY = utcDayStart(NOW);
const day = (offset: number): number => TODAY + offset * DAY_MS;
const at = (offset: number, hour: number): number => day(offset) + hour * HOUR_MS;

interface RowSpec {
  dex: string;
  hourMs: number;
  oi?: number | null;
  volume?: number | null;
  markets?: number;
}

/** One DEX's sums at one hour, as the repository gives them: `markets` rows, each with both figures unless it says otherwise. */
function row(spec: RowSpec): DexHourSums {
  const markets = spec.markets ?? 3;
  const oi = spec.oi === undefined ? 1_000 : spec.oi;
  const volume = spec.volume === undefined ? 500 : spec.volume;
  return { hourMs: spec.hourMs, dex: spec.dex, markets, oiMarkets: oi === null ? 0 : markets, oiUsd: oi, volumeMarkets: volume === null ? 0 : markets, volume24hUsd: volume };
}

/** The day-end row of each listed offset (days before today), with a volume that says which day it is. */
const dayEnds = (dex: string, offsets: number[], extra: Partial<RowSpec> = {}): DexHourSums[] =>
  offsets.map((offset) => row({ dex, hourMs: at(offset, 23), oi: 1_000 + offset, volume: 500 + 10 * offset, ...extra }));

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => -n + i);

describe('the days a range reaches', () => {
  it('is that many complete days before today, today included', () => {
    expect(historyWindow('7d', NOW, null)).toEqual({ fromDay: day(-7), toDay: TODAY });
    expect(historyWindow('30d', NOW, null)).toEqual({ fromDay: day(-30), toDay: TODAY });
    expect(historyWindow('90d', NOW, null)).toEqual({ fromDay: day(-90), toDay: TODAY });
  });

  it('is, for `all`, every day the table holds, never further back than the table keeps, and only today for an empty table', () => {
    expect(historyWindow('all', NOW, at(-12, 9))).toEqual({ fromDay: day(-12), toDay: TODAY });
    expect(historyWindow('all', NOW, at(-900, 0))).toEqual({ fromDay: day(-HIP3_HISTORY_ALL_MAX_DAYS), toDay: TODAY });
    expect(historyWindow('all', NOW, null)).toEqual({ fromDay: TODAY, toDay: TODAY });
  });
});

describe('what stands for a day', () => {
  it('is the row of its last hour, and its volume is that row`s rolling 24 h figure, never a sum of hourly rows', () => {
    // Every hour of yesterday carries a rolling 24 h volume of 500: a sum of 24 hours would be 12,000.
    const hours = Array.from({ length: 24 }, (_, hour) => row({ dex: 'xyz', hourMs: at(-1, hour), oi: 2_000 + hour, volume: 500 }));
    const view = buildHistoryView('7d', NOW, at(-1, 0), hours);
    const entry = view.series[0];
    expect(entry.volumeUsd[view.days.indexOf('2026-12-07')]).toBe(500);
    expect(entry.oiUsd[view.days.indexOf('2026-12-07')]).toBe(2_023);
  });

  it('is read at hour 23 only: a day without that row is missing, not the figure of the hour before or of the day before', () => {
    const rows = [...dayEnds('xyz', [-3, -1]), row({ dex: 'xyz', hourMs: at(-2, 22), oi: 9_999, volume: 9_999 }), row({ dex: 'xyz', hourMs: at(-2, 0), oi: 8_888, volume: 8_888 })];
    const view = buildHistoryView('7d', NOW, at(-3, 0), rows);
    const entry = view.series[0];
    const index = (offset: number): number => view.days.indexOf(new Date(day(offset)).toISOString().slice(0, 10));
    expect(entry.volumeUsd[index(-2)]).toBeNull();
    expect(entry.oiUsd[index(-2)]).toBeNull();
    expect(entry.markets[index(-2)]).toBeNull();
    expect(entry.volumeUsd[index(-3)]).toBe(470);
    expect(entry.volumeUsd[index(-1)]).toBe(490);
  });

  it('ignores a row that stands for no day: another hour of a complete day, or a day outside the range', () => {
    const view = buildHistoryView('7d', NOW, at(-30, 0), [row({ dex: 'xyz', hourMs: at(-4, 12) }), row({ dex: 'xyz', hourMs: at(-30, 23) })]);
    expect(view.series).toEqual([]);
  });

  it('is no figure when the row has neither open interest nor volume (the funding loop makes such a row for an hour the sampler missed)', () => {
    const view = buildHistoryView('7d', NOW, at(-2, 0), [row({ dex: 'xyz', hourMs: at(-2, 23), oi: null, volume: null }), ...dayEnds('xyz', [-1])]);
    const entry = view.series[0];
    expect(entry.markets[view.days.indexOf('2026-12-06')]).toBeNull();
    expect(entry.markets[view.days.indexOf('2026-12-07')]).toBe(3);
  });

  it('keeps a true zero as 0, and a missing figure as null when the other is there', () => {
    const view = buildHistoryView('7d', NOW, at(-2, 0), [row({ dex: 'io', hourMs: at(-2, 23), oi: 0, volume: 0 }), row({ dex: 'io', hourMs: at(-1, 23), oi: 800, volume: null })]);
    const entry = view.series[0];
    expect([entry.oiUsd[5], entry.volumeUsd[5]]).toEqual([0, 0]);
    expect([entry.oiUsd[6], entry.volumeUsd[6]]).toEqual([800, null]);
  });

  it('says how many markets a day had, per DEX, so a chart can say "N of M markets"', () => {
    const rows = [row({ dex: 'xyz', hourMs: at(-2, 23), markets: 128 }), row({ dex: 'xyz', hourMs: at(-1, 23), markets: 61 })];
    const data = buildHistoryData(buildHistoryView('7d', NOW, at(-2, 0), rows), [{ dex: 'xyz', status: 'active', marketsLive: 128 }]);
    expect(data.dexes[0].markets.slice(5, 7)).toEqual([128, 61]);
    expect(data.dexes[0].marketsLive).toBe(128);
    expect(data.total.markets.slice(5, 7)).toEqual([128, 61]);
  });
});

describe('the day in progress', () => {
  it('is flagged incomplete and shows the latest hour of today that has a row, the same hour for every DEX', () => {
    const rows = [
      row({ dex: 'xyz', hourMs: at(0, 13), oi: 1, volume: 1 }),
      row({ dex: 'xyz', hourMs: at(0, 14), oi: 2_000, volume: 700 }),
      row({ dex: 'io', hourMs: at(0, 14), oi: 300, volume: 40 }),
      // para has a row an hour earlier but none at 14:00: it has no figure for today, not the one of 13:00.
      row({ dex: 'para', hourMs: at(0, 13), oi: 55, volume: 5 }),
    ];
    const view = buildHistoryView('7d', NOW, at(0, 0), rows);
    expect(view.todayAsOfMs).toBe(at(0, 14));
    const last = view.days.length - 1;
    expect(view.series.map((entry) => [entry.dex, entry.oiUsd[last], entry.volumeUsd[last]])).toEqual([
      ['io', 300, 40],
      ['xyz', 2_000, 700],
    ]);
    const data = buildHistoryData(view, [{ dex: 'xyz', status: 'active', marketsLive: 3 }]);
    expect(data.incomplete).toEqual({ day: '2026-12-08', asOfMs: at(0, 14) });
  });

  it('has no figure and no asOf when today has no row yet (just after midnight), and is still the day in progress', () => {
    const view = buildHistoryView('7d', NOW, at(-1, 0), dayEnds('xyz', [-1]));
    expect(view.todayAsOfMs).toBeNull();
    const data = buildHistoryData(view, [{ dex: 'xyz', status: 'active', marketsLive: 3 }]);
    expect(data.incomplete).toEqual({ day: '2026-12-08', asOfMs: null });
    expect(data.dexes[0].volumeUsd[data.days.length - 1]).toBeNull();
  });

  it('is never in a total, a mean, a peak or a last day, and its absence is not a missing day', () => {
    const rows = [...dayEnds('xyz', [-3, -2, -1]), row({ dex: 'xyz', hourMs: at(0, 14), oi: 99_999_999, volume: 99_999_999 })];
    const data = buildHistoryData(buildHistoryView('7d', NOW, at(-3, 0), rows), [{ dex: 'xyz', status: 'active', marketsLive: 3 }]);
    const figures = data.dexes[0].figures;
    expect(figures.volume.totalUsd).toBe(470 + 480 + 490);
    expect(figures.volume.peakDay).toEqual({ day: '2026-12-07', volumeUsd: 490 });
    expect(figures.volume.lastDay).toEqual({ day: '2026-12-07', volumeUsd: 490 });
    expect(figures.openInterest.peakDay).toEqual({ day: '2026-12-07', oiUsd: 999 });
    expect(data.dexes[0].coverage).toMatchObject({ firstDay: '2026-12-05', lastDay: '2026-12-08', present: 4, missing: 0 });
  });
});

describe('what is missing and what is not recorded yet', () => {
  it('leaves the days before the first row alone (not recorded yet) and counts the complete days after it that have none', () => {
    const rows = dayEnds('xyz', [-4, -1]); // -3 and -2 are holes; -7 to -5 are before the record
    const data = buildHistoryData(buildHistoryView('7d', NOW, at(-4, 0), rows), [{ dex: 'xyz', status: 'active', marketsLive: 3 }]);
    const series = data.dexes[0];
    expect(series.coverage).toEqual({ firstDay: '2026-12-04', lastDay: '2026-12-07', present: 2, missing: 2 });
    expect(data.coverage).toEqual({ tableFirstDay: '2026-12-04', missingDays: 2 });
    expect(series.volumeUsd.slice(0, 3)).toEqual([null, null, null]);
    expect(series.volumeUsd.slice(3, 7)).toEqual([460, null, null, 490]);
    expect(series.figures.volume).toMatchObject({ daysInRange: 7, daysPresent: 2 });
  });

  it('counts a day as a gap of the record only when NO DEX has a row that day: a DEX that halted has days off, not gaps', () => {
    const rows = [...dayEnds('xyz', [-5, -4, -3, -2, -1]), ...dayEnds('hyna', [-5, -4])];
    const view = buildHistoryView('7d', NOW, at(-5, 0), rows);
    const infos: HistoryDexInfo[] = [
      { dex: 'xyz', status: 'active', marketsLive: 3 },
      { dex: 'hyna', status: 'halted', marketsLive: 0 },
    ];
    const data = buildHistoryData(view, infos);
    expect(data.dexes[1].coverage).toMatchObject({ firstDay: '2026-12-03', lastDay: '2026-12-04', present: 2 });
    expect(data.coverage.missingDays).toBe(0);
    expect(buildDexHistoryData(view, infos[1], infos).coverage.missingDays).toBe(0);
  });

  it('does not count the days after a halted DEX`s last row as missing, but does for an active one (a hole is a hole)', () => {
    const view = buildHistoryView('7d', NOW, at(-6, 0), [...dayEnds('hyna', [-6, -5, -4]), ...dayEnds('xyz', [-6, -5, -4, -3, -2, -1])]);
    const halted = buildHistoryData(view, [{ dex: 'hyna', status: 'halted', marketsLive: 0 }, { dex: 'xyz', status: 'active', marketsLive: 3 }]);
    expect(halted.dexes[0].coverage).toMatchObject({ lastDay: '2026-12-04', missing: 0 });
    const active = buildHistoryData(view, [{ dex: 'hyna', status: 'active', marketsLive: 3 }, { dex: 'xyz', status: 'active', marketsLive: 3 }]);
    expect(active.dexes[0].coverage.missing).toBe(3);
    // A hole inside the rows is a gap whatever the status.
    const holes = buildHistoryView('7d', NOW, at(-6, 0), dayEnds('hyna', [-6, -4]));
    expect(buildHistoryData(holes, [{ dex: 'hyna', status: 'halted', marketsLive: 0 }]).dexes[0].coverage.missing).toBe(1);
  });

  it('gives a DEX with no row an EMPTY series with its reason, not a line of zeros, and keeps it out of the total', () => {
    const view = buildHistoryView('7d', NOW, at(-2, 0), dayEnds('xyz', [-2, -1]));
    const data = buildHistoryData(view, [
      { dex: 'xyz', status: 'active', marketsLive: 3 },
      { dex: 'cash', status: 'halted', marketsLive: 0 },
    ]);
    const cash = data.dexes[1];
    expect(cash).toMatchObject({ dex: 'cash', status: 'halted', volumeUsd: [], oiUsd: [], markets: [], reason: HIP3_REASON.HISTORY_DEX_NO_ROWS });
    expect(cash.coverage).toEqual({ firstDay: null, lastDay: null, present: 0, missing: 0 });
    expect(cash.figures.volume).toMatchObject({ totalUsd: null, dailyMeanUsd: null, lastDay: null, peakDay: null, last7VsPrev7: null, lastTradedDay: null, daysWithVolume: 0, daysPresent: 0 });
    expect(data.dexes[0].reason).toBeNull();
    expect(data.total.volumeUsd).toEqual(data.dexes[0].volumeUsd);
  });

  it('matches the table`s spelling of a DEX to the registry`s without regard to case', () => {
    const view = buildHistoryView('7d', NOW, at(-1, 0), dayEnds('XYZ', [-1]));
    const data = buildHistoryData(view, [{ dex: 'xyz', status: 'active', marketsLive: 3 }]);
    expect(data.dexes[0]).toMatchObject({ dex: 'xyz', reason: null });
    expect(data.dexes[0].volumeUsd[6]).toBe(490);
  });

  it('adds the DEX of every series per day with the null rule: a day is null for the total only when every DEX is', () => {
    const rows = [...dayEnds('xyz', [-2, -1]), ...dayEnds('io', [-1], { markets: 2 })];
    const data = buildHistoryData(buildHistoryView('7d', NOW, at(-2, 0), rows), [
      { dex: 'xyz', status: 'active', marketsLive: 3 },
      { dex: 'io', status: 'active', marketsLive: 2 },
    ]);
    expect(data.total.volumeUsd.slice(5, 7)).toEqual([480, 980]);
    expect(data.total.oiUsd.slice(5, 7)).toEqual([998, 1_998]);
    expect(data.total.markets.slice(5, 7)).toEqual([3, 5]);
  });
});

describe('the figures', () => {
  const thirty = range(30);
  const full = (volumeOf: (offset: number) => number | null): DexHourSums[] =>
    thirty.flatMap((offset) => {
      const volume = volumeOf(offset);
      return volume === null ? [] : [row({ dex: 'xyz', hourMs: at(offset, 23), oi: 1_000, volume })];
    });
  const figuresOf = (rows: DexHourSums[]) => buildHistoryData(buildHistoryView('30d', NOW, at(-30, 0), rows), [{ dex: 'xyz', status: 'active', marketsLive: 3 }]).dexes[0].figures;

  it('gives the total, the mean, the last day and the peak day over the complete days', () => {
    const figures = figuresOf(full((offset) => 100 + offset + 30)); // offsets -30..-1 -> 100..129
    expect(figures.volume).toMatchObject({ totalUsd: 3_435, dailyMeanUsd: 114.5, daysInRange: 30, daysPresent: 30, lastDay: { day: '2026-12-07', volumeUsd: 129 }, peakDay: { day: '2026-12-07', volumeUsd: 129 }, lastTradedDay: '2026-12-07', daysWithVolume: 30 });
  });

  it('compares the last 7 days with the 7 before as a fraction', () => {
    const figures = figuresOf(full((offset) => (offset >= -7 ? 200 : offset >= -14 ? 100 : 50)));
    expect(figures.volume.last7VsPrev7).toBeCloseTo(1, 10);
  });

  it('gives no comparison when one of the 14 days has no row, when the earlier week adds up to 0, or when fewer than 14 days exist', () => {
    expect(figuresOf(full((offset) => (offset === -10 ? null : 100))).volume.last7VsPrev7).toBeNull();
    expect(figuresOf(full((offset) => (offset >= -7 ? 100 : 0))).volume.last7VsPrev7).toBeNull();
    const shortRange = buildHistoryData(buildHistoryView('7d', NOW, at(-7, 0), dayEnds('xyz', range(7))), [{ dex: 'xyz', status: 'active', marketsLive: 3 }]);
    expect(shortRange.dexes[0].figures.volume.last7VsPrev7).toBeNull();
  });

  it('keeps the mean over the days that have a figure and says how many that is', () => {
    const figures = figuresOf(full((offset) => (offset % 2 === 0 ? 100 : null)));
    expect(figures.volume).toMatchObject({ daysInRange: 30, daysPresent: 15, totalUsd: 1_500, dailyMeanUsd: 100 });
  });

  it('finds the last day a DEX traded and how many days it had a volume, a day of 0 volume being a day it did not trade', () => {
    const figures = figuresOf(full((offset) => (offset <= -12 ? 40 : 0)));
    expect(figures.volume).toMatchObject({ lastTradedDay: '2026-11-26', daysWithVolume: 19, daysPresent: 30, lastDay: { day: '2026-12-07', volumeUsd: 0 } });
  });
});

describe('the answers of the section and of a DEX', () => {
  const rows = [...dayEnds('xyz', range(14)), ...dayEnds('io', range(14))];
  const infos: HistoryDexInfo[] = [
    { dex: 'xyz', status: 'active', marketsLive: 3 },
    { dex: 'io', status: 'active', marketsLive: 3 },
    { dex: 'flx', status: 'halted', marketsLive: 0 },
  ];
  const view = buildHistoryView('7d', NOW, at(-14, 0), rows);

  it('fits the contract, with the definition a reader can print', () => {
    const section = hip3HistoryDataSchema.parse(buildHistoryData(view, infos));
    expect(section.definition).toEqual({ day: 'utc', standingHour: 23, volume: 'rolling-24h-at-day-end', openInterest: 'at-day-end' });
    expect(section.dexes.map((entry) => entry.dex)).toEqual(['xyz', 'io', 'flx']);
    expect(hip3HistoryViewSchema.parse(view).series).toHaveLength(2);
  });

  it('gives a DEX the series the section gives it, from the same view', () => {
    const section = buildHistoryData(view, infos);
    const slice = hip3DexHistoryDataSchema.parse(buildDexHistoryData(view, infos[1], infos));
    expect(slice.series).toEqual(section.dexes[1]);
    expect(slice.days).toEqual(section.days);
    expect(slice.incomplete).toEqual(section.incomplete);
    expect(slice.coverage).toEqual(section.coverage);
  });

  it('draws the sparkline from the complete days of the DEX only, and none for a DEX with no row', () => {
    const section = buildHistoryData(view, infos);
    expect(sparkOf(section, 'xyz')).toHaveLength(section.days.length - 1);
    expect(sparkOf(section, 'XYZ')).toEqual(section.dexes[0].volumeUsd.slice(0, -1));
    expect(sparkOf(section, 'flx')).toBeNull();
    expect(sparkOf(section, 'nope')).toBeNull();
    expect(sparkOf(null, 'xyz')).toBeNull();
  });

  it('lists the digest`s DEX first, then the table`s that the digest does not know, then the registry`s extra codes, once each', () => {
    const digest = { dexes: [{ dex: 'xyz', status: 'active', markets: { live: 128 } }, { dex: 'flx', status: 'halted', markets: { live: 0 } }] };
    const listed = historyDexInfos(digest as never, view, ['IO', 'new']);
    expect(listed).toEqual([
      { dex: 'xyz', status: 'active', marketsLive: 128 },
      { dex: 'flx', status: 'halted', marketsLive: 0 },
      { dex: 'io', status: null, marketsLive: null },
      { dex: 'new', status: null, marketsLive: null },
    ]);
    expect(historyDexInfos(null, view).map((info) => info.dex)).toEqual(['io', 'xyz']);
  });
});

describe('the status of a block', () => {
  const view = buildHistoryView('30d', NOW, at(-30, 0), dayEnds('xyz', range(30)));
  const copy = (overrides: Partial<HistoryCopy> = {}): HistoryCopy => ({ view, computedAt: NOW - 60_000, ...overrides });
  const infos = (): HistoryDexInfo[] => [{ dex: 'xyz', status: 'active', marketsLive: 3 }];

  it('is ok with a whole record, with the read time of the view and our own table as its source', () => {
    expect(historyBlock(copy(), infos, true, NOW)).toMatchObject({ status: 'ok', readAt: NOW - 60_000, source: ['liquidterminal'], reasons: [] });
  });

  it('is unavailable with no copy yet, with the switch off (never asking for a copy), and with a table that holds no HIP-3 row', () => {
    expect(historyBlock(null, infos, true, NOW)).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.HISTORY_NO_COPY], data: null });
    expect(historyBlock(copy(), infos, false, NOW)).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.HISTORY_OFF], data: null });
    const empty = buildHistoryView('30d', NOW, null, []);
    expect(historyBlock({ view: empty, computedAt: NOW - 1_000 }, infos, true, NOW)).toMatchObject({ status: 'unavailable', reasons: [HIP3_REASON.HISTORY_NO_ROWS], data: null });
  });

  it('is stale once the copy is older than two periods', () => {
    const late = NOW + HISTORY_STALE_AFTER_MS + 1;
    expect(HISTORY_STALE_AFTER_MS).toBe(2 * HIP3_HISTORY_ACTIVE_S * 1000);
    expect(historyBlock(copy(), infos, true, late)).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.HISTORY_STALE] });
    expect(historyBlock(copy({ computedAt: NOW - HISTORY_STALE_AFTER_MS }), infos, true, NOW).status).toBe('ok');
  });

  it('is partial when the table starts inside the range (the first day is given), and when days of the record are missing', () => {
    const young = buildHistoryView('30d', NOW, at(-3, 0), dayEnds('xyz', range(3)));
    const block = historyBlock({ view: young, computedAt: NOW - 1_000 }, infos, true, NOW);
    expect(block).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.HISTORY_SINCE] });
    expect(block.data?.coverage.tableFirstDay).toBe('2026-12-05');
    const holes = buildHistoryView('30d', NOW, at(-30, 0), dayEnds('xyz', range(30).filter((offset) => offset !== -10)));
    expect(historyBlock({ view: holes, computedAt: NOW - 1_000 }, infos, true, NOW)).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.HISTORY_GAPS] });
    const both = buildHistoryView('30d', NOW, at(-20, 0), dayEnds('xyz', range(20).filter((offset) => offset !== -10)));
    expect(historyBlock({ view: both, computedAt: NOW - 1_000 }, infos, true, NOW).reasons).toEqual([HIP3_REASON.HISTORY_SINCE, HIP3_REASON.HISTORY_GAPS]);
  });

  it('is partial, with an empty series and its reason, for a DEX the table has no row of, and unavailable for a table that has none at all', () => {
    const none: HistoryDexInfo = { dex: 'cash', status: 'halted', marketsLive: 0 };
    const block = dexHistoryBlock(copy(), none, infos, true, NOW);
    expect(block).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.HISTORY_DEX_NO_ROWS] });
    expect(block.data?.series).toMatchObject({ dex: 'cash', volumeUsd: [], reason: HIP3_REASON.HISTORY_DEX_NO_ROWS });
    expect(dexHistoryBlock(copy(), infos()[0], infos, true, NOW)).toMatchObject({ status: 'ok', reasons: [] });
    const empty = buildHistoryView('30d', NOW, null, []);
    expect(dexHistoryBlock({ view: empty, computedAt: NOW - 1_000 }, none, infos, true, NOW)).toMatchObject({ status: 'unavailable', data: null });
  });
});
