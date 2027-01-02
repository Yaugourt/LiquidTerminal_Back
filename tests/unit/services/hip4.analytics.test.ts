/**
 * The provider's daily and hourly series: the recorded readings of 2026-12-07, the rows left out, and the two views
 * with a faked provider and scheduler.
 */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { HIP4_ANALYTICS_1D_LIMIT, HIP4_ANALYTICS_1D_VIEW_KEY, HIP4_ANALYTICS_1H_VIEW_KEY, HIP4_ANALYTICS_CLOSE_MARGIN_MS, HIP4_DAY_MS, HIP4_HOUR_MS } from '../../../src/constants/hip4';
import type { Hip4Series } from '../../../src/contracts/hip4/analytics';
import type { ViewDef, ViewResult } from '../../../src/core/viewScheduler';
import { parseHip4AnalyticsPage, readHip4Series } from '../../../src/services/hip4/hip4.analytics';
import { Hip4AnalyticsService, type Hip4AnalyticsDeps } from '../../../src/services/hip4/hip4.analytics.service';
import daily from '../../fixtures/hip4/analytics1d-1207.json';
import hourly from '../../fixtures/hip4/analytics1h-1207.json';

const READ_AT = Date.UTC(2026, 11, 7, 20, 45, 10);
const DEC_6 = Date.UTC(2026, 11, 6);

const row = (bucket: string, over: Record<string, unknown> = {}) => ({ bucket, fills: 10, volume: 90, buy_volume: 50, sell_volume: 40, fees_usdc: 1.5, unique_users: 3, ...over });

afterEach(() => {
  delete process.env.HIP4_ENABLED;
  delete process.env.HIP4_ANALYTICS_ENABLED;
});

describe('the recorded readings', () => {
  it('give every complete day since 2 May, the buy notional and not the volume', () => {
    const series = readHip4Series(daily.data, HIP4_DAY_MS, READ_AT);
    expect([series.buckets.length, series.dropped]).toEqual([219, 0]);
    expect(series.buckets[0].at).toBe(Date.UTC(2026, 4, 2));
    const last = series.buckets[series.buckets.length - 1];
    expect(last.at).toBe(DEC_6);
    expect([last.fills, Math.round(last.buyNotionalUsdc * 10) / 10, Math.round(last.feesUsdc * 100) / 100, last.users]).toEqual([1_099_416, 9_742_367.9, 6649.58, 1953]);
  });

  it('give the complete hours up to the one before the read, oldest first', () => {
    const series = readHip4Series(hourly.data, HIP4_HOUR_MS, READ_AT);
    expect([series.buckets.length, series.dropped]).toEqual([719, 0]);
    expect(series.buckets[series.buckets.length - 1].at).toBe(Date.UTC(2026, 11, 7, 19));
    expect(series.buckets.every((bucket, i) => i === 0 || bucket.at > series.buckets[i - 1].at)).toBe(true);
  });
});

describe('the bucket in progress', () => {
  const days = [row('2026-12-07T00:00:00'), row('2026-12-06T00:00:00'), row('2026-12-05T00:00:00')];

  it.each([
    ['during the day', Date.UTC(2026, 11, 7, 12), [5, 6]],
    ['a few seconds after midnight, the day just ended is not taken yet', Date.UTC(2026, 11, 7, 0, 0, 3), [5]],
    ['just under the margin', DEC_6 + HIP4_DAY_MS + HIP4_ANALYTICS_CLOSE_MARGIN_MS - 1, [5]],
    ['at the margin', DEC_6 + HIP4_DAY_MS + HIP4_ANALYTICS_CLOSE_MARGIN_MS, [5, 6]],
  ])('is left out: %s', (_name, readAt, expected) => {
    const series = readHip4Series(days, HIP4_DAY_MS, readAt);
    expect(series.buckets.map((bucket) => new Date(bucket.at).getUTCDate())).toEqual(expected);
    expect(series.dropped).toBe(0);
  });
});

describe('a row that cannot be trusted', () => {
  it.each([
    ['not an object', 7],
    ['no bucket', row('', {})],
    ['a date that does not exist', row('2026-11-31T00:00:00')],
    ['not on the step', row('2026-12-01T01:00:00')],
    ['another way of writing', row('2026-12-01')],
    ['negative fills', row('2026-12-01T00:00:00', { fills: -1 })],
    ['half a user', row('2026-12-01T00:00:00', { unique_users: 1.5 })],
    ['no buy volume (the volume is not a stand-in)', row('2026-12-01T00:00:00', { buy_volume: undefined })],
    ['fees as text', row('2026-12-01T00:00:00', { fees_usdc: '3' })],
  ])('is left out and counted: %s', (_name, bad) => {
    const series = readHip4Series([bad, row('2026-12-02T00:00:00')], HIP4_DAY_MS, READ_AT);
    expect([series.buckets.length, series.dropped]).toEqual([1, 1]);
  });

  it('keeps a row given twice the same once, and neither of two that differ', () => {
    const series = readHip4Series(
      [row('2026-12-01T00:00:00'), row('2026-12-01T00:00:00'), row('2026-12-02T00:00:00'), row('2026-12-02T00:00:00', { fills: 11 }), row('2026-12-03T00:00:00')],
      HIP4_DAY_MS,
      READ_AT
    );
    expect(series.buckets.map((bucket) => new Date(bucket.at).getUTCDate())).toEqual([1, 3]);
    expect(series.dropped).toBe(2);
  });

  it('counts nothing for a bucket repeated with the same figures: the block does not stay partial for it', () => {
    const series = readHip4Series([row('2026-12-01T00:00:00'), row('2026-12-01T00:00:00'), row('2026-12-01T00:00:00'), row('2026-12-02T00:00:00')], HIP4_DAY_MS, READ_AT);
    expect([series.buckets.length, series.dropped]).toEqual([2, 0]);
  });

  it('gives an empty series for no row', () => {
    expect(readHip4Series([], HIP4_DAY_MS, READ_AT)).toEqual({ readAtMs: READ_AT, buckets: [], dropped: 0 });
  });

  it.each([null, 'no', {}, { success: false, data: [] }, { data: {} }])('a page that is not one throws: %j', (answer) => {
    expect(() => parseHip4AnalyticsPage(answer)).toThrow();
  });
});

function harness(fetchPage: Hip4AnalyticsDeps['fetchPage']) {
  const peeked: string[] = [];
  const registered: Array<ViewDef<Hip4Series>> = [];
  const stored = new Map<string, ViewResult<unknown>>();
  const scheduler = {
    register: (def: ViewDef<Hip4Series>) => registered.push(def),
    peek: async (def: ViewDef<Hip4Series>) => {
      peeked.push(def.key);
      return stored.get(def.key) ?? null;
    },
  } as unknown as Hip4AnalyticsDeps['scheduler'];
  const fetch = jest.fn(fetchPage);
  const service = new Hip4AnalyticsService({ fetchPage: fetch, scheduler, now: () => READ_AT });
  return { service, fetch, peeked, registered, stored };
}

describe('the two views', () => {
  it('are registered hourly, and each is one call today', async () => {
    const { service, fetch, registered } = harness(async ({ interval }) => (interval === '1d' ? daily : hourly));
    service.registerDefaults();
    expect(registered.map((view) => [view.key, view.cadence])).toEqual([
      [HIP4_ANALYTICS_1D_VIEW_KEY, { activeS: 3600, idleS: 3600 }],
      [HIP4_ANALYTICS_1H_VIEW_KEY, { activeS: 3600, idleS: 3600 }],
    ]);
    expect((await service.computeDaily()).buckets.length).toBe(219);
    expect((await service.computeHourly()).buckets.length).toBe(719);
    expect(fetch.mock.calls).toEqual([[{ interval: '1d', limit: 2000 }], [{ interval: '1h', limit: 720 }]]);
  });

  it('follow the cursor past a full page of days, and stop on a cursor that does not move', async () => {
    const day = (i: number) => row(new Date(DEC_6 - i * HIP4_DAY_MS).toISOString().slice(0, 19));
    const full = Array.from({ length: HIP4_ANALYTICS_1D_LIMIT }, (_, i) => day(i));
    const { service, fetch } = harness(async ({ cursor }) => (cursor ? { data: [day(HIP4_ANALYTICS_1D_LIMIT)], next_cursor: 'c' } : { data: full, next_cursor: 'c' }));
    expect((await service.computeDaily()).buckets.length).toBe(HIP4_ANALYTICS_1D_LIMIT + 1);
    expect(fetch.mock.calls[1]).toEqual([{ interval: '1d', limit: 2000, cursor: 'c' }]);

    const stuck = harness(async () => ({ data: full, next_cursor: 'c' }));
    await stuck.service.computeDaily();
    expect(stuck.fetch).toHaveBeenCalledTimes(2);
  });

  it('a failed read, or one with nothing usable, throws: the scheduler keeps the last copy', async () => {
    await expect(harness(async () => Promise.reject(new Error('502'))).service.computeDaily()).rejects.toThrow('502');
    await expect(harness(async () => ({ success: true, data: [] })).service.computeHourly()).rejects.toThrow('no usable bucket');
    await expect(harness(async () => ({ success: false })).service.computeHourly()).rejects.toThrow();
  });

  it('a route reads the last copy, leaves out one of another shape, and starts no call', async () => {
    const { service, fetch, stored } = harness(async () => daily);
    expect(await service.daily()).toEqual({ on: true, series: null });
    const series = readHip4Series(daily.data, HIP4_DAY_MS, READ_AT);
    stored.set(HIP4_ANALYTICS_1D_VIEW_KEY, { data: series, computedAt: 'a', refreshEveryS: 3600 });
    expect((await service.daily()).series).toEqual(series);
    stored.set(HIP4_ANALYTICS_1D_VIEW_KEY, { data: { rows: [] }, computedAt: 'b', refreshEveryS: 3600 });
    expect((await service.daily()).series).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['HIP4_ENABLED', 'HIP4_ANALYTICS_ENABLED'])('%s=false registers nothing and does not look at the views', async (name) => {
    process.env[name] = 'false';
    const { service, peeked, registered } = harness(async () => daily);
    service.registerDefaults();
    expect([await service.daily(), await service.hourly()]).toEqual([
      { on: false, series: null },
      { on: false, series: null },
    ]);
    expect([registered, peeked]).toEqual([[], []]);
  });
});
