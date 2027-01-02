/**
 * The blocks of `GET /traders/activity`: the hourly samples of our 24 h count as read from the API on 2026-12-07 (2,196
 * samples, with the low, peak and gaps the Activity mockup computed from them, an independent count), and
 * the data indexer's most active lists, 24 h count and ranking totals read on 2026-12-18.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { tradersActivitySchema, type ActivityRequest } from '../../../src/contracts/traders/activity';
import { TRADERS_REASON } from '../../../src/contracts/traders/status';
import { activeListRead, activeRead, rankingRead } from '../../../src/services/traders/traders.reads';

jest.mock('../../../src/services/traders/traders.inputs', () => ({ defaultTradersInputs: () => ({}) }));
import { buildTradersActivity, gapsOf, hourly, type TradersActivityInput } from '../../../src/services/traders/traders.activity';
import { TradersActivityService } from '../../../src/services/traders/traders.activity.service';
import { tradersActivityQuerySchema } from '../../../src/schemas/traders.schema';
import type { TradersInputs } from '../../../src/services/traders/traders.inputs';

const f = JSON.parse(readFileSync(path.join(__dirname, '../../fixtures/traders/activity.json'), 'utf8'));
const HOUR = 3_600_000;
const lastSample = f.series.points[f.series.points.length - 1].time as number;
/** The clock of the series read: its last sample is the hour in progress. */
const SERIES_NOW = f.series.readAt as number;
const TODAY = f.readAt.list24 + 5_000;

const request = (over: Partial<ActivityRequest> = {}): ActivityRequest => ({ series: '30d', hours: 24, ...over });
function input(over: Partial<TradersActivityInput> = {}): TradersActivityInput {
  return {
    request: request(),
    active: activeRead(f.active, f.readAt.active),
    rankings: { '7d': rankingRead(f.rankings['7d'], f.readAt.ranking), '30d': rankingRead(f.rankings['30d'], f.readAt.ranking), all: rankingRead(f.rankings.all, f.readAt.ranking) },
    series: f.series,
    list: activeListRead({ data: f.lists['24'] }, 24, f.readAt.list24),
    file: null,
    vaults: null,
    now: SERIES_NOW,
    ...over,
  };
}

describe('the hourly series', () => {
  const answer = buildTradersActivity(input({ request: request({ series: 'all' }) }));

  it('is valid, marks the hour still being rewritten, and keeps it out of the low and the peak', () => {
    expect(tradersActivitySchema.safeParse(answer).success).toBe(true);
    expect(answer.series.status).toBe('ok');
    expect(answer.series.data?.hourInProgress).toBe(lastSample);
    expect(answer.series.data?.low).toEqual({ time: f.mockup.min.t, value: f.mockup.min.v });
    expect(answer.series.data?.peak).toEqual({ time: f.mockup.max.t, value: f.mockup.max.v });
  });

  it('lists the missing hours as gaps, never joined, as the mockup counted them', () => {
    expect(answer.series.data?.gaps.map((gap) => [gap.from, gap.hours])).toEqual(f.mockup.gaps);
    expect(answer.series.data?.missingHours).toBe(f.mockup.missing);
  });

  it('gives the weekday means from the last sample of each UTC day, never from the day before', () => {
    const monday = Date.UTC(2026, 10, 30);
    // 24 h counts of a Sunday at 10 and a Monday at 100: the samples of Monday climb from one to the other.
    const points = [
      { time: monday - HOUR, value: 10 },
      ...Array.from({ length: 24 }, (_, hour) => ({ time: monday + hour * HOUR, value: 10 + ((hour + 1) * 90) / 24 })),
    ];
    const read = buildTradersActivity(input({ series: { points, readAt: monday + 25 * HOUR }, now: monday + 25 * HOUR })).weekday.data!;
    expect(read).toEqual({ daysComplete: 2, days: [{ weekday: 0, days: 1, mean: 100 }, { weekday: 6, days: 1, mean: 10 }] });
    // While the last hour of Monday runs, Monday is not counted.
    const running = buildTradersActivity(input({ series: { points, readAt: monday + 23.5 * HOUR }, now: monday + 23.5 * HOUR })).weekday.data!;
    expect(running.days).toEqual([{ weekday: 6, days: 1, mean: 10 }]);
  });

  it('counts each day of the recorded samples once', () => {
    const days = answer.weekday.data?.days ?? [];
    expect(answer.weekday.data?.daysComplete).toBe(92);
    expect(days.reduce((sum, day) => sum + day.days, 0)).toBe(92);
    expect(Math.round(days[0].mean)).toBe(77890);
    expect(days.reduce((best, day) => (day.mean > best.mean ? day : best)).weekday).toBe(3);
  });

  it('a window ends at the last sample; the change runs from its first to its last complete hour', () => {
    const week = buildTradersActivity(input({ request: request({ series: '7d' }) })).series.data!;
    expect(week.points[week.points.length - 1].time).toBe(lastSample);
    expect(week.points[0].time).toBeGreaterThanOrEqual(lastSample - 167 * HOUR);
    expect(week.change?.to.time).toBe(lastSample - HOUR);
    expect(week.change?.pct).toBeCloseTo(((week.change!.to.value - week.change!.from.value) / week.change!.from.value) * 100, 9);
  });

  it('is stale, with its figures, when the last sample is old; empty when nothing is stored', () => {
    const later = buildTradersActivity(input({ now: TODAY }));
    expect(later.series.status).toBe('stale');
    expect(later.series.reasons).toEqual([TRADERS_REASON.SERIES_STALE]);
    expect(later.series.data?.hourInProgress).toBeNull();
    const empty = buildTradersActivity(input({ series: { points: [], readAt: TODAY }, now: TODAY }));
    expect(empty.series.status).toBe('unavailable');
    expect(empty.weekday.reasons).toEqual([TRADERS_REASON.SERIES_EMPTY]);
  });

  it('says the samples were not read when the read failed, never that none is stored', () => {
    const unread = buildTradersActivity(input({ series: null, now: TODAY }));
    expect(unread.series).toMatchObject({ status: 'unavailable', reasons: [TRADERS_REASON.SAMPLES_NOT_READ] });
    expect(unread.weekday.reasons).toEqual([TRADERS_REASON.SAMPLES_NOT_READ]);
  });

  it('keeps one sample per hour and finds a gap of any length', () => {
    expect(hourly([{ time: 10 * HOUR + 5, value: 1 }, { time: 10 * HOUR + 600_000, value: 2 }])).toEqual([{ time: 10 * HOUR, value: 2 }]);
    expect(gapsOf([{ time: 0, value: 1 }, { time: 4 * HOUR, value: 1 }])).toEqual([{ from: HOUR, hours: 3 }]);
  });
});

describe('the glance', () => {
  it('gives the four counts with the share of the next longer window', () => {
    const g = buildTradersActivity(input({ now: TODAY })).glance;
    expect(g.status).toBe('ok');
    expect(g.data?.traded24h?.count).toBe(f.active.value);
    expect(g.data?.traded7d?.count).toBe(f.rankings['7d'].total);
    expect(g.data?.shares.dayOfWeek).toBeCloseTo(f.active.value / f.rankings['7d'].total, 12);
    expect(g.data?.shares.monthOfAll).toBeCloseTo(f.rankings['30d'].total / f.rankings.all.total, 12);
  });

  it('a missing count leaves its cell and its shares null, the block partial', () => {
    const g = buildTradersActivity(input({ now: TODAY, active: null })).glance;
    expect(g.status).toBe('partial');
    expect(g.data?.traded24h).toBeNull();
    expect(g.data?.shares.dayOfWeek).toBeNull();
    expect(g.reasons).toContain(TRADERS_REASON.ACTIVE_NOT_READ);
  });
});

describe('the most active addresses', () => {
  it('keeps the source order, counts the rows read, and writes fills per minute over the window', () => {
    for (const hours of [1, 4, 12, 24, 168] as const) {
      const raw = f.lists[String(hours)] as Array<{ user: string; fill_count: number; total_volume: number; unique_coins: number; last_activity: string }>;
      const answer = buildTradersActivity(input({ now: TODAY, request: request({ hours }), list: activeListRead({ data: raw }, hours, f.readAt[`list${hours}`]) }));
      const m = answer.mostActive.data!;
      expect(m.rowsRead).toBe(raw.length);
      expect(m.rows.map((row) => row.address)).toEqual(raw.map((row) => row.user.toLowerCase()));
      m.rows.forEach((row, i) => {
        expect(row.fills).toBe(raw[i].fill_count);
        expect(row.fillsPerMinute).toBeCloseTo(raw[i].fill_count / (hours * 60), 9);
        expect(row.lastFill).toBe(Date.parse(`${raw[i].last_activity}Z`));
      });
    }
  });

  it('without the vault list the marks are null and the block partial; without the list it is unavailable', () => {
    const answer = buildTradersActivity(input({ now: TODAY }));
    expect(answer.mostActive.status).toBe('partial');
    expect(answer.mostActive.data?.rows.every((row) => row.vault === null && row.name === null)).toBe(true);
    const none = buildTradersActivity(input({ now: TODAY, list: null }));
    expect(none.mostActive.status).toBe('unavailable');
    expect(none.mostActive.reasons).toEqual([TRADERS_REASON.ACTIVE_LIST_NOT_READ]);
  });
});

describe('the query and the service', () => {
  it('takes the windows it serves and refuses any other', () => {
    expect(tradersActivityQuerySchema.parse({})).toEqual({ series: '30d', hours: 24 });
    expect(tradersActivityQuerySchema.parse({ series: 'all', hours: '168' })).toEqual({ series: 'all', hours: 168 });
    expect(tradersActivityQuerySchema.safeParse({ hours: '2' }).success).toBe(false);
    expect(tradersActivityQuerySchema.safeParse({ series: '1y' }).success).toBe(false);
  });

  it('asks the list of the window asked, answers null when off or when nothing is read', async () => {
    const asked: number[] = [];
    const inputs = {
      active24h: async () => activeRead(f.active, f.readAt.active),
      ranking: async (w: '7d' | '30d' | 'all') => rankingRead(f.rankings[w], f.readAt.ranking),
      seriesKept: async () => f.series,
      activeList: async (hours: number) => (asked.push(hours), activeListRead({ data: f.lists[String(hours)] }, hours, f.readAt[`list${hours}`])),
      file: async () => null,
      vaults: async () => null,
    } as unknown as TradersInputs;
    const service = new TradersActivityService({ inputs, enabled: () => true, now: () => TODAY });
    expect(await service.get({ series: '7d', hours: 4 })).not.toBeNull();
    expect(asked).toEqual([4]);
    expect(await new TradersActivityService({ inputs, enabled: () => false, now: () => TODAY }).get(request())).toBeNull();
    const nothing = { active24h: async () => null, ranking: async () => null, seriesKept: async () => Promise.reject(new Error('down')), activeList: async () => null, file: async () => null, vaults: async () => null } as unknown as TradersInputs;
    expect(await new TradersActivityService({ inputs: nothing, enabled: () => true, now: () => TODAY }).get(request())).toBeNull();
  });
});
