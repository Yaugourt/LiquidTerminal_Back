/**
 * The blocks of the Activity tab on the recorded readings (series of 2026-12-07, market list of 08:56 that day): the
 * glance, the steps, the hours of the day, where the contracts are, the most traded markets, and every way of being
 * partial or unavailable. The expected figures of the series were computed from the raw readings, apart from this code.
 */
import { HIP4_ANALYTICS_STALE_AFTER_MS, HIP4_DAY_MS, HIP4_HOUR_MS, HIP4_STREAM_DOWN_AFTER_MS } from '../../../src/constants/hip4';
import { hip4ActivityHistorySchema, hip4ActivitySchema } from '../../../src/contracts/hip4/activity';
import type { Hip4Bucket, Hip4Series } from '../../../src/contracts/hip4/analytics';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { buildHip4Activity, hasHip4ActivityData, hip4Glance, type Hip4ActivityInput } from '../../../src/services/hip4/hip4.activity';
import { buildHip4ActivityHistory, hasHip4ActivityHistoryData, hip4Hours, hip4Steps } from '../../../src/services/hip4/hip4.activity-history';
import { readHip4Series } from '../../../src/services/hip4/hip4.analytics';
import { buildHip4Overview } from '../../../src/services/hip4/hip4.overview';
import { Hip4SizeCounters } from '../../../src/services/hip4/hip4.size-counters';
import daily from '../../fixtures/hip4/analytics1d-1207.json';
import hourly from '../../fixtures/hip4/analytics1h-1207.json';
import { RECORDED_AT, RECORDED_SPOT_AT, recordedCopy, recordedDigest } from '../../fixtures/hip4/recorded';

jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

const READ_AT = Date.UTC(2026, 11, 7, 20, 45, 10);
const day = (date: string): number => Date.parse(`${date}T00:00:00Z`);

const DAILY = readHip4Series(daily.data, HIP4_DAY_MS, READ_AT);
const HOURLY = readHip4Series(hourly.data, HIP4_HOUR_MS, READ_AT);
const series = (buckets: Hip4Bucket[], over: Partial<Hip4Series> = {}): Hip4Series => ({ readAtMs: READ_AT, buckets, dropped: 0, ...over });
const read = (value: Hip4Series | null, on = true) => ({ on, series: value });

/** A day or an hour with the fills and the notional given. */
const bucket = (at: number, fills: number, buyNotionalUsdc = 1_000): Hip4Bucket => ({ at, fills, buyNotionalUsdc, feesUsdc: 1, users: 5 });
const DAY0 = day('2026-03-01');
/** One day per figure, from DAY0. */
const daysOf = (fills: number[], notional: (i: number) => number = () => 1_000): Hip4Bucket[] => fills.map((value, i) => bucket(DAY0 + i * HIP4_DAY_MS, value, notional(i)));
/** All the hours of the days `from`..`to`, the fills given by day and hour. */
const hoursOf = (from: number, to: number, fills: (day: number, hour: number) => number): Hip4Bucket[] => {
  const out: Hip4Bucket[] = [];
  for (let d = from; d <= to; d += HIP4_DAY_MS) for (let h = 0; h < 24; h += 1) out.push(bucket(d + h * HIP4_HOUR_MS, fills(d, h)));
  return out;
};

describe('the glance', () => {
  it('gives the last complete day and the 30 days that end with it', () => {
    const glance = hip4Glance(DAILY);
    expect(glance.day.at).toBe(day('2026-12-06'));
    expect(glance.window).toEqual({ from: day('2026-11-07'), to: day('2026-12-06'), days: 30 });
    expect(glance.sums.fills).toBe(22_382_904);
    expect(glance.sums.buyNotionalUsdc).toBeCloseTo(298_035_124.0212, 3);
    expect(glance.sums.feesUsdc).toBeCloseTo(207_745.8348, 3);
    expect(glance.peak.fills).toEqual({ at: day('2026-12-04'), value: 1_561_148 });
    expect(glance.peak.buyNotionalUsdc.at).toBe(day('2026-11-14'));
    expect(glance.peak.feesUsdc.at).toBe(day('2026-11-14'));
    expect(glance.users).toEqual({ highest: { at: day('2026-11-26'), value: 2047 }, lowest: { at: day('2026-11-11'), value: 1837 } });
  });

  it('counts the calendar, not the rows: a missing day is not made up by an older one', () => {
    const holed = series(DAILY.buckets.filter((b) => b.at !== day('2026-11-20')));
    expect(hip4Glance(holed).window).toEqual({ from: day('2026-11-07'), to: day('2026-12-06'), days: 29 });
  });

  it('of one day is that day', () => {
    const glance = hip4Glance(series(daysOf([7])));
    expect(glance.window).toEqual({ from: DAY0, to: DAY0, days: 1 });
    expect(glance.sums).toEqual({ fills: 7, buyNotionalUsdc: 1_000, feesUsdc: 1 });
    expect(glance.users).toEqual({ highest: { at: DAY0, value: 5 }, lowest: { at: DAY0, value: 5 } });
  });
});

describe('the steps', () => {
  it('are 10 October and 25 November on the recorded days', () => {
    const steps = hip4Steps(DAILY.buckets);
    expect(steps.map((step) => step.at)).toEqual([day('2026-10-10'), day('2026-11-25')]);
    expect(steps.map((step) => [step.before.fills, step.on.fills])).toEqual([
      [40_846, 218_390],
      [400_598, 1_224_666],
    ]);
  });

  const flat = (n: number, value: number): number[] => new Array<number>(n).fill(value);

  it('need a doubling on the day that lasts a week and that the money does not follow', () => {
    expect(hip4Steps(daysOf([...flat(7, 100), ...flat(7, 300)])).map((step) => step.at)).toEqual([DAY0 + 7 * HIP4_DAY_MS]);
    // One busy day, then as before: five times the days around does not double their week.
    expect(hip4Steps(daysOf([...flat(7, 100), 500, ...flat(6, 100)]))).toEqual([]);
    // The limit of a mean: one day large enough to double the week alone (over eight times) is taken for a step.
    expect(hip4Steps(daysOf([...flat(7, 100), 900, ...flat(6, 100)]))).toHaveLength(1);
    // The money rose as much: more activity, not a step.
    expect(hip4Steps(daysOf([...flat(7, 100), ...flat(7, 300)], (i) => (i < 7 ? 1_000 : 3_000)))).toEqual([]);
    // Fills up 3 times, notional 1.8 times: 1.67 times more exactly is still a step, a little less is not.
    expect(hip4Steps(daysOf([...flat(7, 100), ...flat(7, 300)], (i) => (i < 7 ? 1_670 : 3_000)))).toHaveLength(1);
    expect(hip4Steps(daysOf([...flat(7, 100), ...flat(7, 300)], (i) => (i < 7 ? 1_660 : 3_000)))).toEqual([]);
    // Twice the day before while the week did not double, though the money fell.
    expect(hip4Steps(daysOf([...flat(6, 300), 100, ...flat(7, 250)], (i) => (i < 7 ? 4_000 : 1_000)))).toEqual([]);
  });

  it('are known only with the seven days from them, and never across a hole', () => {
    const jump = daysOf([...flat(7, 100), ...flat(7, 300)]);
    expect(hip4Steps(jump.slice(0, 13))).toEqual([]);
    expect(hip4Steps(jump.filter((_, i) => i !== 3))).toEqual([]);
    expect(hip4Steps(jump.filter((_, i) => i !== 10))).toEqual([]);
    expect(hip4Steps([])).toEqual([]);
    expect(hip4Steps(daysOf([5]))).toEqual([]);
  });

  it('never divide by a day or a week of nothing', () => {
    expect(hip4Steps(daysOf([...flat(7, 0), ...flat(7, 300)]))).toEqual([]);
    expect(hip4Steps(daysOf([...flat(7, 100), ...flat(7, 300)], (i) => (i < 7 ? 0 : 10)))).toEqual([]);
  });
});

describe('the hours of the day', () => {
  it('on the recorded readings: 28 days cut at the step of 25 November, and the last 7', () => {
    const { data, leftOut } = hip4Hours(HOURLY.buckets, day('2026-11-25'));
    expect(leftOut).toBe(false);
    expect(data!.month).toMatchObject({ from: day('2026-11-25'), to: day('2026-12-06'), days: 12, cutAtStep: true });
    expect(data!.week).toMatchObject({ from: day('2026-11-30'), to: day('2026-12-06'), days: 7, cutAtStep: false });
    const midnight = data!.month.hours[0];
    expect([midnight.hour, midnight.mean.fills, midnight.low.fills, midnight.high.fills]).toEqual([0, 49_309, 10_030, 86_016]);
    expect(midnight.mean.buyNotionalUsdc).toBeCloseTo(468_674.36, 2);
    expect(data!.week.hours[23].mean.fills).toBeCloseTo(34_609.4286, 3);
    expect(data!.week.hours[12].mean.users).toBeCloseTo(410.7143, 3);
  });

  it('without a step, take the 28 days before the last one reached', () => {
    const { data } = hip4Hours(HOURLY.buckets, null);
    expect(data!.month).toMatchObject({ from: day('2026-11-09'), to: day('2026-12-06'), days: 28, cutAtStep: false });
  });

  const from = day('2026-03-01');
  const to = day('2026-03-10');

  it('cut both periods at a step inside the last 7 days, the day of the step included', () => {
    const step = day('2026-03-08');
    const hours = hoursOf(from, to, (d, h) => (d < step ? 100 : 500) + h);
    const { data } = hip4Hours(hours, step);
    for (const period of [data!.month, data!.week]) {
      expect(period).toMatchObject({ from: step, to, days: 3, cutAtStep: true });
      expect(period.hours[5].mean.fills).toBe(505);
    }
  });

  it('count whole days only, say which are left out, and give nothing when a period has none', () => {
    const hours = hoursOf(from, to, () => 1).filter((b) => b.at !== day('2026-03-09') + 3 * HIP4_HOUR_MS);
    const holed = hip4Hours(hours, null);
    expect(holed.leftOut).toBe(true);
    expect(holed.data!.week).toMatchObject({ from: day('2026-03-04'), to, days: 6 });

    // A step today or after the last whole day: nothing of the new regime to average.
    expect(hip4Hours(hours, day('2026-03-11')).data).toBeNull();
    expect(hip4Hours([], null)).toEqual({ data: null, leftOut: false });
    expect(hip4Hours([bucket(from, 1)], null).data).toBeNull();
  });

  it('end on the last day the hours have reached the end of, the one in progress left out', () => {
    const hours = [...hoursOf(from, to, () => 1), bucket(to + HIP4_DAY_MS, 9)];
    expect(hip4Hours(hours, null).data!.week.to).toBe(to);
  });
});

describe('the history blocks', () => {
  const build = (d: Hip4Series | null, h: Hip4Series | null, now = READ_AT, on = true) => hip4ActivityHistorySchema.parse(buildHip4ActivityHistory({ daily: read(d, on), hourly: read(h, on), now }));

  it('are ok on the recorded readings', () => {
    const history = build(DAILY, HOURLY);
    expect([history.days.status, history.hours.status]).toEqual(['ok', 'ok']);
    expect([history.days.data!.points.length, history.days.data!.missingDays, history.days.data!.steps.length]).toEqual([219, 0, 2]);
    expect(history.hours.data!.month.days).toBe(12);
    expect(history.days.readAt).toBe(READ_AT);
  });

  it('say when the copies are old, when rows were left out and when days are missing', () => {
    const late = build(DAILY, HOURLY, READ_AT + HIP4_ANALYTICS_STALE_AFTER_MS + 1);
    expect([late.days.status, late.days.reasons, late.hours.status]).toEqual(['stale', [HIP4_REASON.ANALYTICS_STALE], 'stale']);
    const bad = build(series(DAILY.buckets, { dropped: 2 }), HOURLY);
    expect([bad.days.status, bad.days.reasons, bad.hours.status]).toEqual(['partial', [HIP4_REASON.ANALYTICS_ROWS_DROPPED], 'partial']);
    const holed = build(series(DAILY.buckets.filter((b) => b.at !== day('2026-07-01'))), HOURLY);
    expect([holed.days.status, holed.days.reasons, holed.days.data!.missingDays]).toEqual(['partial', [HIP4_REASON.ANALYTICS_DAYS_MISSING], 1]);
  });

  it('need the days for the hours, and each series for itself', () => {
    const noHours = build(DAILY, null);
    expect([noHours.days.status, noHours.hours.status, noHours.hours.reasons]).toEqual(['ok', 'unavailable', [HIP4_REASON.ANALYTICS_NO_COPY]]);
    const noDays = build(null, HOURLY);
    expect([noDays.days.status, noDays.hours.status]).toEqual(['unavailable', 'unavailable']);
    expect(hasHip4ActivityHistoryData(noDays)).toBe(false);
    expect(build(series([]), HOURLY).days.reasons).toEqual([HIP4_REASON.ANALYTICS_NO_COPY]);
    expect(build(null, null, READ_AT, false).days.reasons).toEqual([HIP4_REASON.ANALYTICS_OFF]);
  });

  it('say when no day of hours is whole', () => {
    const history = build(DAILY, series(HOURLY.buckets.slice(-5)));
    expect([history.hours.status, history.hours.reasons]).toEqual(['unavailable', [HIP4_REASON.HOURS_NO_WHOLE_DAY]]);
  });

  it('of one day of history have no step and no hole', () => {
    const history = build(series(daysOf([3])), null);
    expect([history.days.status, history.days.data!.steps, history.days.data!.missingDays]).toEqual(['ok', [], 0]);
  });
});

const NOW = RECORDED_AT;
const digest = recordedDigest();
const input = (over: Partial<Hip4ActivityInput> = {}): Hip4ActivityInput => ({
  copy: recordedCopy(),
  digest,
  contextsAt: RECORDED_SPOT_AT,
  daily: read(series(DAILY.buckets, { readAtMs: NOW - 60_000 })),
  sizes: { on: true, downSince: null, read: null },
  trades: { isOn: () => true, lastTrade: () => null },
  now: NOW,
  ...over,
});
const live = (over: Partial<Hip4ActivityInput> = {}) => hip4ActivitySchema.parse(buildHip4Activity(input(over)));

describe('where the contracts are, and the most traded markets', () => {
  const overview = buildHip4Overview({ copy: recordedCopy(), digest, contextsAt: RECORDED_SPOT_AT, trades: { isOn: () => true, lastTrade: () => null }, now: NOW });

  it('are the Overview figures, group by group', () => {
    const where = live().where.data!;
    expect([where.marketsOpen, where.contracts24h]).toEqual([digest.totals.marketsOpen, digest.totals.contracts24h]);
    expect(where.byCategory.map(({ marketsTraded: _traded, ...row }) => row)).toEqual(digest.byCategory.map((row) => ({ category: row.category, marketsOpen: row.marketsOpen, contracts24h: row.contracts24h, shareOfContracts: row.shareOfContracts })));
    expect(where.byCategory.map((row) => row.contracts24h)).toEqual(overview.byCategory.data!.rows.map((row) => row.contracts24h));
    expect(where.byDeployer.map((row) => [row.deployer, row.contracts24h])).toEqual(overview.byDeployer.data!.rows.map((row) => [row.deployer, row.contracts24h]));
    const traded = digest.markets.filter((row) => (row.contracts24h ?? 0) > 0).length;
    expect(where.marketsTraded).toBe(traded);
    expect(where.byDeployer.reduce((sum, row) => sum + (row.marketsTraded ?? 0), 0)).toBe(traded);
  });

  it('list the 25 most traded, the Overview ten first, with the share of all down to each', () => {
    const rows = live().mostTraded.data!.rows;
    expect(rows).toHaveLength(25);
    expect(rows.slice(0, 10).map((row) => [row.kind, row.id])).toEqual(overview.mostTraded.data!.byContracts.map((row) => [row.kind, row.id]));
    const total = digest.totals.contracts24h!;
    expect(rows[0].shareOfContracts).toBeCloseTo(rows[0].contracts24h! / total, 12);
    expect(rows[24].cumulativeShare).toBeCloseTo(rows.reduce((sum, row) => sum + row.contracts24h!, 0) / total, 12);
    expect(rows.every((row, i) => i === 0 || row.contracts24h! <= rows[i - 1].contracts24h!)).toBe(true);
  });

  it('without contexts say no market traded rather than zero', () => {
    const activity = live({ digest: recordedDigest({ withContexts: false }), contextsAt: null });
    expect(activity.where.status).toBe('partial');
    expect([activity.where.data!.marketsTraded, activity.where.data!.contracts24h, activity.where.data!.byCategory[0].marketsTraded]).toEqual([null, null, null]);
    expect([activity.mostTraded.status, activity.mostTraded.data]).toEqual(['unavailable', null]);
  });

  it('are unavailable without a market list, while the glance is served', () => {
    const activity = live({ copy: null, digest: null, contextsAt: null });
    expect([activity.glance.status, activity.where.status, activity.mostTraded.status]).toEqual(['ok', 'unavailable', 'unavailable']);
    expect(activity.asOf.marketsAt).toBeNull();
    expect(hasHip4ActivityData(activity)).toBe(true);
  });
});

describe('the glance block', () => {
  it('is partial for a missing day inside its window and not for one before it', () => {
    const without = (date: string) => live({ daily: read(series(DAILY.buckets.filter((b) => b.at !== day(date)), { readAtMs: NOW })) }).glance;
    expect([without('2026-11-20').status, without('2026-11-20').reasons]).toEqual(['partial', [HIP4_REASON.ANALYTICS_DAYS_MISSING]]);
    expect(without('2026-10-20').status).toBe('ok');
  });

  it('is stale, off or unavailable with the series', () => {
    expect(live({ daily: read(series(DAILY.buckets, { readAtMs: NOW - HIP4_ANALYTICS_STALE_AFTER_MS - 1 })) }).glance.status).toBe('stale');
    expect(live({ daily: read(null) }).glance.reasons).toEqual([HIP4_REASON.ANALYTICS_NO_COPY]);
    expect(live({ daily: read(null, false) }).glance.reasons).toEqual([HIP4_REASON.ANALYTICS_OFF]);
  });
});

describe('the sizes block', () => {
  const H = HIP4_HOUR_MS;
  const counted = (connectedAt: number, now: number) => {
    const counters = new Hip4SizeCounters();
    counters.restore(null, connectedAt);
    counters.connected(connectedAt);
    return () => counters.read(now);
  };
  const sizesOf = (sizes: Hip4ActivityInput['sizes'], now = NOW) => live({ sizes, now }).sizes;

  it('is ok when the counting covers the whole window', () => {
    const block = sizesOf({ on: true, downSince: null, read: counted(NOW - 30 * H, NOW)() });
    expect([block.status, block.reasons, block.data!.coveredMs === block.data!.to - block.data!.from]).toEqual(['ok', [], true]);
  });

  it('is partial since a start inside the window', () => {
    const block = sizesOf({ on: true, downSince: null, read: counted(NOW - 2 * H, NOW)() });
    expect([block.status, block.reasons, block.data!.coveredMs]).toEqual(['partial', [HIP4_REASON.SIZES_SINCE_START], 2 * H]);
  });

  it('is stale once the stream has been down a minute, unavailable while nothing is counted or the feed is off', () => {
    const read = counted(NOW - 30 * H, NOW)();
    expect(sizesOf({ on: true, downSince: NOW - HIP4_STREAM_DOWN_AFTER_MS, read }).status).toBe('stale');
    expect(sizesOf({ on: true, downSince: NOW - 1_000, read }).status).toBe('ok');
    expect(sizesOf({ on: true, downSince: null, read: null }).reasons).toEqual([HIP4_REASON.SIZES_NOT_STARTED]);
    expect(sizesOf({ on: true, downSince: NOW - HIP4_STREAM_DOWN_AFTER_MS, read: null }).reasons).toEqual([HIP4_REASON.SIZES_NOT_STARTED, HIP4_REASON.STREAM_DOWN]);
    expect(sizesOf({ on: false, downSince: null, read: null }).reasons).toEqual([HIP4_REASON.FILLS_FEED_OFF]);
  });

  it('nothing at all is no answer', () => {
    const activity = live({ copy: null, digest: null, contextsAt: null, daily: read(null) });
    expect(hasHip4ActivityData(activity)).toBe(false);
  });
});
