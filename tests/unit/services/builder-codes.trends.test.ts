/**
 * The blocks of `GET /builder-codes/trends` on the real daily rows of 2026-11-15 to 2026-12-19 (15 builders), against a
 * recount written in the test, then the rule that decides a day was read, the days with no reading, the weeks, the
 * states of every block and the service (memo, last copy, switch). The ranges longer than the real file are SYNTHETIC
 * (generated series): they test the shape and the rules, not figures.
 */
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));

import { builderCodesTrendsQuerySchema, builderCodesTrendsSchema } from '../../../src/contracts/builder-codes/trends';
import { BUILDER_CODES_REASON } from '../../../src/contracts/builder-codes/status';
import { buildBuilderCodesTrends, daysBetween, hasTrendsData, mondayOf, readDays, type BuilderCodesTrendsInput } from '../../../src/services/builder-codes/builder-codes.trends';
import { BuilderCodesTrendsService, type BuilderCodesTrendsDeps } from '../../../src/services/builder-codes/builder-codes.trends.service';
import { lastDayShown, type BuilderHistoryRead } from '../../../src/repositories/prisma/builder-daily.repository';
import { codeDigest } from '../../../src/services/builder-codes/builder-codes.rows';
import { RAW, recordedStats } from '../../fixtures/builder-codes/recorded';
import { HISTORY_AT, HISTORY_END, historyOf, REAL_BUILDERS, REAL_ROWS, syntheticBuilders, syntheticRows, type DailyRow } from '../../fixtures/builder-codes/trends';

const MINUTE = 60_000;
const withheldDigests = new Set([codeDigest('WITHHELD01'), codeDigest('WITHHELD02')]);

const inputOf = (change: Partial<BuilderCodesTrendsInput> & { rows?: readonly DailyRow[]; rangeDays?: number | null } = {}): BuilderCodesTrendsInput => {
  const { rows = REAL_ROWS, rangeDays = 30, ...rest } = change;
  return { range: '30d', history: historyOf(rows, REAL_BUILDERS, { rangeDays, end: HISTORY_END }), stats: recordedStats(HISTORY_AT), withheld: withheldDigests, now: HISTORY_AT, ...rest };
};
const dayIndex = (days: readonly string[], day: string) => days.indexOf(day);

describe('the daily history of the real rows, 30 days', () => {
  const answer = buildBuilderCodesTrends(inputOf());
  const days = daysBetween('2026-11-20', HISTORY_END);

  it('fits its contract, every block ok, each with its read time and sources', () => {
    expect(builderCodesTrendsSchema.safeParse(answer).success).toBe(true);
    for (const entry of [answer.coverage, answer.fees, answer.pairs, answer.active, answer.concentration, answer.weeks]) {
      expect(entry.status).toBe('ok');
      expect(entry.readAt).toBe(HISTORY_AT);
      expect(entry.source).toEqual(['hyperliquid', 'liquidterminal']);
    }
    expect(answer.recent.source).toEqual(['hypedexer']);
    expect(answer.asOf).toEqual({ historyAt: HISTORY_AT, statsAt: HISTORY_AT });
  });

  it('says the coverage once: 30 days, all read, last read day 19 Dec, 15 tracked', () => {
    expect(answer.coverage.data).toEqual({ range: '30d', firstDay: '2026-11-20', lastReadDay: HISTORY_END, daysInRange: 30, daysRead: 30, missingDays: [], tracked: 15, behind: null });
    expect(answer.fees.data?.days).toEqual(days);
  });

  it('gives each day the sum of the rows of the day, builder by builder, largest first', () => {
    const data = answer.fees.data;
    const inRange = REAL_ROWS.filter((row) => row.day >= '2026-11-20');
    const total = (day: string) => inRange.filter((row) => row.day === day).reduce((sum, row) => sum + row.fees, 0);
    days.forEach((day, index) => expect(data?.total[index]).toBeCloseTo(total(day), 4));
    expect(data?.builders).toHaveLength(12);
    const totals = data?.builders.map((entry) => entry.total) ?? [];
    expect([...totals].sort((a, b) => b - a)).toEqual(totals);
    const first = data?.builders[0];
    const recount = inRange.filter((row) => row.builderId === REAL_BUILDERS.find((entry) => entry.address === first?.address)?.id).reduce((sum, row) => sum + row.fees, 0);
    expect(first?.total).toBeCloseTo(recount, 4);
    // The 12 and the others add up to the day.
    days.forEach((day, index) => {
      const parts = (data?.builders ?? []).reduce((sum, entry) => sum + (entry.fees[index] ?? 0), 0) + (data?.others.fees[index] ?? 0);
      expect(parts).toBeCloseTo(total(day), 4);
    });
    expect(data?.others.count).toBe(3);
  });

  it('counts builder-user pairs (a sum over builders) and active builders per day', () => {
    const inRange = REAL_ROWS.filter((row) => row.day >= '2026-11-20');
    days.forEach((day, index) => {
      const rows = inRange.filter((row) => row.day === day);
      expect(answer.pairs.data?.pairs[index]).toBe(rows.reduce((sum, row) => sum + row.users, 0));
      expect(answer.pairs.data?.newPairs[index]).toBe(rows.reduce((sum, row) => sum + row.newUsers, 0));
      expect(answer.active.data?.active[index]).toBe(rows.filter((row) => row.fills > 0).length);
    });
  });

  it('gives the share of the day held by that day\'s largest 1, 5 and 10 builders, over all tracked builders', () => {
    const data = answer.concentration.data;
    days.forEach((day, index) => {
      const fees = REAL_ROWS.filter((row) => row.day === day).map((row) => row.fees).sort((a, b) => b - a);
      const all = fees.reduce((a, b) => a + b, 0);
      const share = (k: number) => fees.slice(0, k).reduce((a, b) => a + b, 0) / all;
      expect(data?.top1[index]).toBeCloseTo(share(1), 10);
      expect(data?.top5[index]).toBeCloseTo(share(5), 10);
      expect(data?.top10[index]).toBeCloseTo(share(10), 10);
    });
  });

  it('keeps the names the section shows and withholds the two codes of the default list', () => {
    const named = answer.fees.data?.builders.map((entry) => entry.name) ?? [];
    expect(named.some((name) => name.text === 'TRUSTHL')).toBe(true);
    expect(named.filter((name) => name.withheld).length).toBeGreaterThan(0);
    expect(JSON.stringify(answer)).not.toMatch(/WITHHELD\d{2}/);
  });
});

describe('the fee rates of the real rows', () => {
  const rates = buildBuilderCodesTrends(inputOf()).rates;
  const data = rates.data;
  const of = (code: string) => data?.builders.find((entry) => entry.name.text === code);
  const middle = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;
  };

  it('are the fees of a day over the volume of the same day, in basis points, for the 12 largest of the 30 days', () => {
    expect(rates.source).toEqual(['hyperliquid', 'liquidterminal']);
    expect(data?.days).toEqual(daysBetween('2026-11-20', HISTORY_END));
    expect(data?.builders).toHaveLength(12);
    expect(data?.limitsBp).toEqual({ perps: 10, spot: 100 });
    for (const entry of data?.builders ?? []) {
      const id = REAL_BUILDERS.find((builder) => builder.address === entry.address)?.id;
      const rows = REAL_ROWS.filter((row) => row.builderId === id && row.day >= '2026-11-20');
      const sum = (pick: (row: DailyRow) => number) => rows.reduce((total, row) => total + pick(row), 0);
      rows.forEach((row) => expect(entry.bp[dayIndex(data?.days ?? [], row.day)]).toBeCloseTo((row.fees / row.volume) * 10_000, 3));
      expect(entry.averageBp).toBeCloseTo((sum((row) => row.fees) / sum((row) => row.volume)) * 10_000, 3);
      expect(entry.medianBp).toBeCloseTo(middle(rows.map((row) => (row.fees / row.volume) * 10_000)), 3);
    }
  });

  it('read flat where the app charges one rate, and wide where it does not', () => {
    const spread = (code: string) => {
      const values = (of(code)?.bp ?? []).filter((value): value is number => value !== null);
      return [Math.min(...values), Math.max(...values)];
    };
    expect(spread('TRUSTHL').map((value) => Math.round(value * 100) / 100)).toEqual([10, 10]);
    expect(spread('INVO').map((value) => Math.round(value * 100) / 100)).toEqual([3.5, 3.5]);
    const [low, high] = spread('BITGETWALLET');
    expect(high - low).toBeGreaterThan(5);
  });

  it('do not move with the range asked, and leave a day not read or without volume empty', () => {
    const rows = REAL_ROWS.filter((row) => row.day !== '2026-12-07').map((row) => (row.day === '2026-12-10' && row.builderId === 1 ? { ...row, volume: 0 } : row));
    const answer = buildBuilderCodesTrends(inputOf({ rows, rangeDays: null, range: 'all' }));
    const first = answer.rates.data?.builders.find((entry) => entry.address === REAL_BUILDERS[0].address);
    expect(answer.rates.data?.days).toEqual(daysBetween('2026-11-20', HISTORY_END));
    expect(first?.bp[dayIndex(answer.rates.data?.days ?? [], '2026-12-07')]).toBeNull();
    expect(first?.bp[dayIndex(answer.rates.data?.days ?? [], '2026-12-10')]).toBeNull();
    expect(first?.medianBp).toBeCloseTo(10, 3);
  });
});

describe('the weeks (Monday to Sunday, UTC)', () => {
  const answer = buildBuilderCodesTrends(inputOf());
  const rows = answer.weeks.data?.rows ?? [];

  it('lists 13 weeks, newest first, from the Monday of the last day', () => {
    expect(mondayOf('2026-12-19')).toBe('2026-12-14');
    expect(rows).toHaveLength(13);
    expect(rows[0]).toMatchObject({ start: '2026-12-14', end: '2026-12-20', daysRead: 6, daysDue: 7, complete: false });
    expect(rows[1]).toMatchObject({ start: '2026-12-07', end: '2026-12-13', daysRead: 7, complete: true });
  });

  it('gives figures and a change only for complete weeks, the change only against a complete week', () => {
    const fees = (from: string) => REAL_ROWS.filter((row) => row.day >= from && row.day <= daysBetween(from, '2026-12-31')[6]).reduce((sum, row) => sum + row.fees, 0);
    const pairs = (from: string) => REAL_ROWS.filter((row) => row.day >= from && row.day <= daysBetween(from, '2026-12-31')[6]).reduce((sum, row) => sum + row.users, 0);
    // Read on Monday the 21st: the week is over, its Sunday is not in yet.
    expect(rows[0].builderFees).toEqual({ value: null, reason: BUILDER_CODES_REASON.WEEK_LATE });
    expect(rows[0].change).toEqual({ value: null, reason: BUILDER_CODES_REASON.WEEK_LATE });
    expect(rows[1].builderFees.value).toBeCloseTo(fees('2026-12-07'), 4);
    expect(rows[1].pairsPerDay.value).toBeCloseTo(pairs('2026-12-07') / 7, 6);
    expect(rows[1].change.value).toBeCloseTo(fees('2026-12-07') / fees('2026-11-30') - 1, 10);
    // Nov 16 to 22 is complete, Nov 9 to 15 holds one read day: no change for the first week of the table.
    const week = rows.find((row) => row.start === '2026-11-16');
    expect(week?.complete).toBe(true);
    expect(week?.change).toEqual({ value: null, reason: BUILDER_CODES_REASON.PREVIOUS_WEEK_PARTIAL });
    expect(answer.weeks.data).toMatchObject({ complete: 4, partial: 9 });
  });

  it.each([
    ['the Sunday itself, its files to come', '2026-12-20T23:59:00Z', 6, BUILDER_CODES_REASON.WEEK_RUNNING, 8],
    ['the Monday after: over, one file short', '2026-12-21T00:00:00Z', 7, BUILDER_CODES_REASON.WEEK_LATE, 9],
    ['the Wednesday after, the longest delay seen', '2026-12-23T12:00:00Z', 7, BUILDER_CODES_REASON.WEEK_LATE, 9],
  ])('says a week is not over only until its Sunday has closed: %s', (_, clock, daysDue, reason, partial) => {
    const weeks = buildBuilderCodesTrends(inputOf({ now: Date.parse(clock) })).weeks.data;
    expect(weeks?.rows[0]).toMatchObject({ start: '2026-12-14', daysRead: 6, daysDue, complete: false, builderFees: { value: null, reason }, change: { value: null, reason } });
    expect(weeks).toMatchObject({ complete: 4, partial });
  });

  it('gives no figure for a week some builders are missing from, even with its seven days read', () => {
    const withBehind = (behind: BuilderHistoryRead['behind']) => buildBuilderCodesTrends(inputOf({ history: { ...historyOf(REAL_ROWS, REAL_BUILDERS, { rangeDays: 30, end: HISTORY_END }), behind } })).weeks.data;
    const missing = { value: null, reason: BUILDER_CODES_REASON.WEEK_BUILDERS_MISSING };
    // One builder stops on Thursday the 10th: the week of the 7th lacks it, the one before does not.
    const one = withBehind([{ readTo: '2026-12-10', builders: 1 }]);
    expect(one?.rows[1]).toMatchObject({ start: '2026-12-07', daysRead: 7, complete: false, buildersMissing: 1, builderFees: missing, pairsPerDay: missing, change: missing });
    expect(one?.rows[2]).toMatchObject({ start: '2026-11-30', complete: true, buildersMissing: 0 });
    expect(one?.rows[2].change.value).not.toBeNull();
    expect(one).toMatchObject({ complete: 3, partial: 10 });
    // Read to the Sunday: that week has everyone.
    expect(withBehind([{ readTo: '2026-12-13', builders: 1 }])?.rows[1]).toMatchObject({ complete: true, buildersMissing: 0 });
    // A builder never read is in no week.
    expect(withBehind([{ readTo: null, builders: 2 }])).toMatchObject({ complete: 0, partial: 13 });
  });

  it('calls a running week incomplete only when one of its days so far was not read', () => {
    const holed = buildBuilderCodesTrends(inputOf({ rows: REAL_ROWS.filter((row) => row.day !== '2026-12-16'), now: Date.parse('2026-12-20T12:00:00Z') })).weeks.data;
    expect(holed?.rows[0]).toMatchObject({ daysRead: 5, daysDue: 6, builderFees: { value: null, reason: BUILDER_CODES_REASON.WEEK_PARTIAL } });
    expect(holed).toMatchObject({ complete: 4, partial: 9 });
  });
});

describe('a day with no reading', () => {
  const late = ['2026-12-19'];
  const gap = ['2026-12-07', '2026-12-08'];
  // A day whose total is under 5 % of the median of the days before it: a file read half way, kept in the table.
  const tiny = REAL_ROWS.map((row) => (row.day === '2026-12-12' ? { ...row, fees: row.fees / 1000 } : row));
  const answer = buildBuilderCodesTrends(inputOf({ rows: tiny.filter((row) => !late.concat(gap).includes(row.day)) }));

  it('is null in every series, never 0, and listed once in the coverage', () => {
    const missing = ['2026-12-07', '2026-12-08', '2026-12-12', '2026-12-19'];
    expect(answer.coverage.data).toMatchObject({ daysInRange: 30, daysRead: 26, missingDays: missing, lastReadDay: '2026-12-18' });
    const days = answer.fees.data?.days ?? [];
    for (const day of missing) {
      const i = dayIndex(days, day);
      expect(answer.fees.data?.total[i]).toBeNull();
      for (const entry of answer.fees.data?.builders ?? []) expect(entry.fees[i]).toBeNull();
      expect(answer.fees.data?.others.fees[i]).toBeNull();
      expect(answer.pairs.data?.pairs[i]).toBeNull();
      expect(answer.active.data?.active[i]).toBeNull();
      expect(answer.concentration.data?.top1[i]).toBeNull();
    }
    expect(answer.fees.data?.total[dayIndex(days, '2026-12-09')]).toBeGreaterThan(0);
  });

  it('keeps the builder with no row on a read day as a true 0', () => {
    const data = answer.fees.data;
    const index = dayIndex(data?.days ?? [], '2026-12-10');
    const zeros = (data?.builders ?? []).filter((entry) => entry.fees[index] === 0);
    const present = new Set(REAL_ROWS.filter((row) => row.day === '2026-12-10').map((row) => row.builderId));
    expect(zeros.length).toBe((data?.builders ?? []).filter((entry) => !present.has(REAL_BUILDERS.find((b) => b.address === entry.address)?.id ?? -1)).length);
  });

  it('says which builders are behind, and gives them no zero on the days their files were not read', () => {
    const history = historyOf(REAL_ROWS.filter((row) => !(row.builderId === 1 && row.day >= '2026-12-18')), REAL_BUILDERS, { rangeDays: 30, end: HISTORY_END });
    const readTo = '2026-12-17';
    const first = REAL_BUILDERS.find((builder) => builder.id === 1)?.address;
    const lastTwo = (input: typeof history) => buildBuilderCodesTrends(inputOf({ history: input })).fees.data?.builders.find((entry) => entry.address === first)?.fees.slice(-2);
    expect(lastTwo(history)).toEqual([0, 0]);
    const behind = { ...history, behind: [{ readTo, builders: 1 }], largest: history.largest.map((entry) => (entry.id === 1 ? { ...entry, readTo } : { ...entry, readTo: HISTORY_END })) };
    expect(lastTwo(behind)).toEqual([null, null]);
    const late = buildBuilderCodesTrends(inputOf({ history: behind }));
    expect(builderCodesTrendsSchema.safeParse(late).success).toBe(true);
    expect(late.coverage.data).toMatchObject({ daysRead: 30, missingDays: [], behind: { builders: 1, from: '2026-12-18', sinceFrom: 1 } });
    // Never read, or read to a day before the range: the whole range lacks it. Read to the last day: nobody is behind.
    const from = (...value: BuilderHistoryRead['behind']) => buildBuilderCodesTrends(inputOf({ history: { ...history, behind: value } })).coverage.data?.behind;
    expect(from({ builders: 2, readTo: null })).toEqual({ builders: 2, from: '2026-11-20', sinceFrom: 2 });
    expect(from({ builders: 2, readTo: '2026-01-01' })).toEqual({ builders: 2, from: '2026-11-20', sinceFrom: 2 });
    expect(from({ builders: 1, readTo: HISTORY_END })).toBeNull();
  });

  it('counts each builder behind once, and how many of them lack every day since the date given', () => {
    const history = historyOf(REAL_ROWS, REAL_BUILDERS, { rangeDays: 30, end: HISTORY_END });
    const of = (...behind: BuilderHistoryRead['behind']) => buildBuilderCodesTrends(inputOf({ history: { ...history, tracked: 180, behind } })).coverage.data?.behind;
    // One builder stuck ten days back, 170 a day short of the last day read.
    expect(of({ readTo: '2026-12-09', builders: 1 }, { readTo: '2026-12-18', builders: 170 })).toEqual({ builders: 171, from: '2026-12-10', sinceFrom: 1 });
    // The same on a day whose first files are stored but that does not count as read yet: the 170 are up to date.
    const started = { ...history, end: '2026-12-20', days: [...history.days, { ...history.days[history.days.length - 1], day: '2026-12-20', fees: 1, rows: 3 }] };
    const got = buildBuilderCodesTrends(inputOf({ history: { ...started, tracked: 180, behind: [{ readTo: '2026-12-09', builders: 1 }, { readTo: HISTORY_END, builders: 170 }] } })).coverage.data;
    expect(got).toMatchObject({ lastReadDay: HISTORY_END, behind: { builders: 1, from: '2026-12-10', sinceFrom: 1 } });
    // Two that stop before the range lack all of it, whatever the day each stops on.
    expect(of({ readTo: null, builders: 1 }, { readTo: '2026-11-01', builders: 1 }, { readTo: '2026-12-09', builders: 3 })).toEqual({ builders: 5, from: '2026-11-20', sinceFrom: 2 });
  });

  it('leaves the weeks with a missing day without figures', () => {
    const rows = answer.weeks.data?.rows ?? [];
    expect(rows[1]).toMatchObject({ start: '2026-12-07', daysRead: 4, complete: false });
    expect(rows[1].builderFees.value).toBeNull();
    expect(rows[1].change.reason).toBe(BUILDER_CODES_REASON.WEEK_PARTIAL);
    // The week before the gap is complete and keeps its change against the one before it.
    expect(rows[2].change.value).not.toBeNull();
  });
});

describe('the rule that decides a day was read (Q248)', () => {
  const day = (index: number, fees: number, rows = 3) => ({ day: daysBetween('2026-01-01', '2026-12-31')[index], fees, pairs: 1, active: 1, rows, top1: fees, top5: fees, top10: fees });
  const end = (index: number) => daysBetween('2026-01-01', '2026-12-31')[index];

  it('reads a first day with a positive total and rejects one with no row or a zero total', () => {
    expect([...readDays([day(0, 100)], end(0)).keys()]).toEqual([end(0)]);
    expect(readDays([day(0, 0)], end(0)).size).toBe(0);
    expect(readDays([day(0, 100), day(2, 100)], end(2)).has(end(1))).toBe(false);
  });

  it('takes the median of the read days before the day: 5 % is read, just under is not', () => {
    const base = Array.from({ length: 10 }, (_, i) => day(i, 1000));
    expect(readDays([...base, day(10, 50)], end(10)).has(end(10))).toBe(true);
    expect(readDays([...base, day(10, 49.9)], end(10)).has(end(10))).toBe(false);
  });

  it('counts only the 60 read days before, and skips the missing ones when counting back', () => {
    // 70 days at 1000, then 60 read days at 100: the median of the last 60 is 100, so a day at 5 is read.
    const old = Array.from({ length: 70 }, (_, i) => day(i, 1000));
    const recent = Array.from({ length: 60 }, (_, i) => day(70 + i, 100));
    expect(readDays([...old, ...recent, day(130, 5)], end(130)).has(end(130))).toBe(true);
    expect(readDays([...old, ...recent, day(130, 4.9)], end(130)).has(end(130))).toBe(false);
    // A rejected day does not enter the median.
    const withTiny = readDays([...old.slice(0, 10), day(10, 1), day(11, 1000)], end(11));
    expect(withTiny.has(end(10))).toBe(false);
    expect(withTiny.has(end(11))).toBe(true);
  });

  it('works with few read days (two) and when a long gap leaves the first day after it to the rule', () => {
    expect([...readDays([day(0, 1000), day(1, 40), day(2, 60)], end(2)).keys()]).toEqual([end(0), end(2)]);
  });
});

describe('the other ranges (SYNTHETIC series)', () => {
  const end = '2026-12-19';
  const rows = syntheticRows(end, 420);
  const builders = syntheticBuilders();
  const answerOf = (range: '90d' | '180d' | 'all', rangeDays: number | null) => buildBuilderCodesTrends({ range, end, history: historyOf(rows, builders, { rangeDays, end }), stats: null, withheld: new Set(), now: HISTORY_AT });

  it.each([
    ['90d', 90],
    ['180d', 180],
    ['all', 420],
  ] as const)('%s: every daily block holds one slot per day of the range, all read', (range, count) => {
    const answer = answerOf(range, range === 'all' ? null : count);
    expect(builderCodesTrendsSchema.safeParse(answer).success).toBe(true);
    expect(answer.coverage.data).toMatchObject({ daysInRange: count, daysRead: count, missingDays: [], lastReadDay: end });
    for (const entry of [answer.fees.data, answer.pairs.data, answer.active.data, answer.concentration.data]) expect(entry?.days).toHaveLength(count);
    expect(answer.fees.data?.builders).toHaveLength(12);
    expect(answer.fees.data?.others.count).toBe(8);
  });

  it('starts "all" on the first stored day, never before', () => {
    const answer = buildBuilderCodesTrends({ range: '180d', end, history: historyOf(syntheticRows(end, 40), builders, { rangeDays: 180, end }), stats: null, withheld: new Set(), now: HISTORY_AT });
    expect(answer.coverage.data).toMatchObject({ firstDay: '2026-11-10', daysInRange: 40 });
  });
});

describe('the recent windows (the data indexer, not the files)', () => {
  const recent = buildBuilderCodesTrends(inputOf()).recent;

  it('gives 24 hours, 7 days and 30 days of builder fees as the totals say, with the change of the period before', () => {
    const rows = recent.data?.rows ?? [];
    expect(rows.map((row) => row.window)).toEqual(['24h', '7d', '30d']);
    expect(rows[0].builderFees).toBe(RAW.stats['24h'].current.totalBuilderFees);
    expect(rows[0].previous).toBe(RAW.stats['24h'].previous.totalBuilderFees);
    expect(rows[0].change.value).toBeCloseTo(RAW.stats['24h'].variations.totalBuilderFeesPct / 100, 12);
    expect(rows[2].builderFees).toBe(RAW.stats['30d'].current.totalBuilderFees);
    expect(rows[2].change.value).toBeCloseTo(RAW.stats['30d'].variations.totalBuilderFeesPct / 100, 12);
  });

  it('withholds the change over 7 days, as the Overview does, with its reason and no previous figure', () => {
    const week = recent.data?.rows[1];
    expect(week?.builderFees).toBe(RAW.stats['7d'].current.totalBuilderFees);
    expect(week?.previous).toBeNull();
    expect(week?.change).toEqual({ value: null, reason: BUILDER_CODES_REASON.PREVIOUS_WEEK_UNVERIFIED });
  });
});

describe('the states of the blocks', () => {
  it('has no daily block and a recent block when the table could not be read; the page is still served', () => {
    const answer = buildBuilderCodesTrends(inputOf({ history: null }));
    for (const entry of [answer.coverage, answer.fees, answer.pairs, answer.active, answer.concentration, answer.rates, answer.weeks]) {
      expect(entry.status).toBe('unavailable');
      expect(entry.data).toBeNull();
      expect(entry.reasons).toEqual([BUILDER_CODES_REASON.HISTORY_NOT_READ]);
    }
    expect(answer.recent.status).toBe('ok');
    expect(hasTrendsData(answer)).toBe(true);
  });

  it('says the table is empty, one reason, not a row of zeros', () => {
    const answer = buildBuilderCodesTrends(inputOf({ rows: [] }));
    expect(answer.coverage).toMatchObject({ status: 'unavailable', reasons: [BUILDER_CODES_REASON.HISTORY_EMPTY], data: null });
    expect(answer.weeks.status).toBe('unavailable');
    expect(builderCodesTrendsSchema.safeParse(answer).success).toBe(true);
  });

  it('is stale past three minutes, keeping its figures and its own read time', () => {
    const answer = buildBuilderCodesTrends(inputOf({ now: HISTORY_AT + 4 * MINUTE, stats: recordedStats(HISTORY_AT + 4 * MINUTE) }));
    expect(answer.fees.status).toBe('stale');
    expect(answer.fees.readAt).toBe(HISTORY_AT);
    expect(answer.fees.reasons).toEqual([BUILDER_CODES_REASON.HISTORY_STALE]);
    expect(answer.fees.data).not.toBeNull();
    expect(answer.recent.status).toBe('ok');
  });

  it('has no recent block without the totals, and nothing at all without either (a 503)', () => {
    const answer = buildBuilderCodesTrends(inputOf({ stats: null }));
    expect(answer.recent).toMatchObject({ status: 'unavailable', reasons: [BUILDER_CODES_REASON.STATS_NOT_READ] });
    expect(answer.fees.status).toBe('ok');
    expect(hasTrendsData(buildBuilderCodesTrends(inputOf({ stats: null, history: null })))).toBe(false);
  });
});

describe('the query', () => {
  it('defaults to 90d and refuses another range', () => {
    expect(builderCodesTrendsQuerySchema.parse({}).range).toBe('90d');
    expect(builderCodesTrendsQuerySchema.parse({ range: 'all' }).range).toBe('all');
    expect(builderCodesTrendsQuerySchema.safeParse({ range: '7d' }).success).toBe(false);
  });
});

describe('the service', () => {
  const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
  const make = (over: Partial<BuilderCodesTrendsDeps> = {}) => {
    const clock = { now: NOW };
    const history = jest.fn(async (query: { range: string }, end: string) => historyOf(REAL_ROWS, REAL_BUILDERS, { rangeDays: 30, end, largest: 12 }, clock.now + query.range.length * 0));
    const deps: BuilderCodesTrendsDeps = {
      inputs: { statsAll: async () => recordedStats(NOW) },
      history,
      enabled: () => true,
      withheld: () => withheldDigests,
      now: () => clock.now,
      ...over,
    };
    return { service: new BuilderCodesTrendsService(deps), history, clock };
  };

  it('ends the range on the last day a file can exist (the 20th at noon on the 21st) and reads the table once a minute per range', async () => {
    const { service, history, clock } = make();
    const first = await service.get({ range: '30d' });
    expect(first).not.toBeNull();
    // The file of the 20th is not there yet at noon on the 21st (HTTP 403 at the time): the day is shown as missing.
    expect(JSON.parse(first?.json ?? '{}').data.coverage.data.lastReadDay).toBe('2026-12-19');
    expect(history).toHaveBeenCalledTimes(1);
    expect(history.mock.calls[0][1]).toBe('2026-12-20');
    clock.now += 30_000;
    await service.get({ range: '30d' });
    expect(history).toHaveBeenCalledTimes(1);
    clock.now += 40_000;
    await service.get({ range: '30d' });
    expect(history).toHaveBeenCalledTimes(2);
    await service.get({ range: '90d' });
    expect(history).toHaveBeenCalledTimes(3);
  });

  it('serves the same body, hence the same ETag, inside the minute', async () => {
    const { service, clock } = make();
    const a = await service.get({ range: '30d' });
    clock.now += 5_000;
    const b = await service.get({ range: '30d' });
    expect(b?.etag).toBe(a?.etag);
  });

  it('serves the last read, with its own time, when a later read fails, and nothing when none ever worked', async () => {
    const failing = jest.fn().mockRejectedValue(new Error('down'));
    const { service: never } = make({ history: failing, inputs: { statsAll: async () => null } });
    expect(await never.get({ range: '30d' })).toBeNull();

    const { service, history, clock } = make();
    await service.get({ range: '30d' });
    history.mockRejectedValue(new Error('down'));
    clock.now += 4 * MINUTE;
    const answer = JSON.parse((await service.get({ range: '30d' }))?.json ?? '{}').data;
    expect(answer.fees.status).toBe('stale');
    expect(answer.fees.readAt).toBe(NOW);
  });

  it('answers null when the section is off, before anything is read', async () => {
    const { service, history } = make({ enabled: () => false });
    expect(await service.get({ range: '30d' })).toBeNull();
    expect(history).not.toHaveBeenCalled();
  });
});

describe('the last day of the range', () => {
  it.each([
    ['one day behind yesterday, still on time', '2026-12-19', '2026-12-20', '2026-12-19'],
    ['three days behind, the longest delay seen', '2026-12-17', '2026-12-20', '2026-12-17'],
    ['four days behind: the table is late, the missing days are shown', '2026-12-16', '2026-12-20', '2026-12-20'],
    ['nothing stored', null, '2026-12-20', '2026-12-20'],
    ['a stored day that has not closed is not shown', '2026-12-21', '2026-12-20', '2026-12-20'],
  ])('%s', (_, stored, closed, want) => {
    expect(lastDayShown(stored, closed)).toBe(want);
  });
});
