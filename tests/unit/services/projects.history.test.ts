/**
 * The stored days of the linked projects: "How far is each one from its best day?", "Who is gaining deposits, week after
 * week?" and the line of one project, on the real histories read on 29 December (`tests/fixtures/projects`, 33 whole days).
 * A case the recording does not hold is made by taking something out of it.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/prisma.content.service', () => ({ prismaContent: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/core/cache.service', () => ({ cacheService: { getOrSet: jest.fn(async (_key: string, read: () => Promise<unknown>) => read()) } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: jest.fn() } }));
jest.mock('../../../src/clients/hyperliquid/hype/hype.client', () => ({ HyperliquidHypeClient: {} }));
jest.mock('../../../src/services/defillama/defillama-context.service', () => ({ DefiLlamaContextService: {} }));

import { projectHistorySchema, projectsHistorySchema } from '../../../src/contracts/projects/history';
import { projectsOverviewSchema, PROJECTS_REASON } from '../../../src/contracts/projects/overview';
import { PROJECTS_HISTORY_EMPTY_TTL_S, PROJECTS_HISTORY_TTL_S } from '../../../src/constants/projects';
import { cacheService } from '../../../src/core/cache.service';
import { redisService } from '../../../src/core/redis.service';
import { ProjectTvlDayRepository, type TvlDay, type TvlSpan } from '../../../src/repositories/prisma/project-tvl-day.repository';
import { historyCopy, historyData, hypeAt, projectHistoryData, weekChanges, weekDaysTo, type HistoryCopy } from '../../../src/services/projects/projects.history';
import { loadHistory, loadSeries } from '../../../src/services/projects/projects.history.service';
import { movesProjects } from '../../../src/services/projects/projects.moves.service';
import { buildProjectsOverview } from '../../../src/services/projects/projects.overview';
import { tvlDays } from '../../../src/services/projects/projects.tvl-days';
import { HYPE_CLOSES, INDEX, movesCopy, READ_AT, ROWS, SERIES, valueOn } from '../../fixtures/projects/moves';

const TO = '2026-12-28';
const PROJECTS = movesProjects(ROWS, INDEX);
/** What the table holds after one pass of the daily reading. */
const STORED: Record<string, TvlDay[]> = Object.fromEntries(Object.entries(SERIES).map(([slug, points]) => [slug, tvlDays(points, TO)]));
const readOf = (stored: Record<string, TvlDay[]> = STORED) => {
  const spans = Object.entries(stored).map(([slug, days]): TvlSpan => {
    const peakUsd = Math.max(...days.map((row) => row.tvlUsd));
    return { slug, firstDay: days[0].day, lastDay: days[days.length - 1].day, peakUsd, peakDay: [...days].reverse().find((row) => row.tvlUsd === peakUsd)!.day };
  });
  const wanted = new Set(weekDaysTo(TO));
  return { spans, last: TO, points: Object.entries(stored).flatMap(([slug, days]) => days.filter((row) => wanted.has(row.day)).map((row) => ({ slug, ...row }))) };
};
const PRICES = hypeAt(HYPE_CLOSES, READ_AT);
const COPY = historyCopy(readOf(), PRICES, READ_AT);
const closeOf = new Map(HYPE_CLOSES);
const overview = (history: HistoryCopy | null, now = READ_AT) => buildProjectsOverview({ directory: { readAt: now, rows: ROWS, categories: [] }, index: null, moves: movesCopy(PROJECTS), history, publicGoodsApproved: 0, now });

describe('the price of HYPE at 00:00 UTC', () => {
  it('is the close of the day before, and the close of a day still running is no close', () => {
    expect(PRICES.get('2026-12-28')).toBe(closeOf.get('2026-12-27'));
    // The copy was read on the 29th: the 28th was over, its close opens the 29th.
    expect(PRICES.get('2026-12-29')).toBe(closeOf.get('2026-12-28'));
    expect(hypeAt(HYPE_CLOSES, Date.parse('2026-12-28T10:00:00Z')).has('2026-12-29')).toBe(false);
    expect(PRICES.has('2026-11-24')).toBe(false);
  });
});

describe('the best day of each project', () => {
  const data = historyData(ROWS, PROJECTS, COPY);

  it('fits its contract, the nearest to its best day first, small projects counted apart', () => {
    expect(projectsHistorySchema.safeParse(data).success).toBe(true);
    const large = Object.entries(STORED).filter(([slug, days]) => PROJECTS[slug] !== undefined && Math.max(...days.map((row) => row.tvlUsd)) >= 100_000);
    expect(data.peaks).toHaveLength(large.length);
    expect(data.peaks.length + data.underFloor + data.withoutPoint).toBe(Object.keys(STORED).length);
    expect(data.peaks.every((row, i, all) => i === 0 || row.share <= all[i - 1].share)).toBe(true);
    const kinetiq = data.peaks.find((row) => row.title === 'Kinetiq')!;
    expect(kinetiq).toMatchObject({ peakUsd: 729_650_240, peakDay: '2026-12-01', firstDay: '2026-11-26', nowUsd: valueOn('kinetiq', TO) });
    expect(kinetiq.share).toBeCloseTo(valueOn('kinetiq', TO)! / 729_650_240, 12);
  });

  it('leaves out a project without a point on the last day, and one no row is drawn under', () => {
    const stopped = { ...STORED, kinetiq: STORED.kinetiq.slice(0, -1) };
    const cut = historyData(ROWS, PROJECTS, historyCopy(readOf(stopped), PRICES, READ_AT));
    expect(cut.withoutPoint).toBe(1);
    expect(cut.peaks.some((row) => row.title === 'Kinetiq')).toBe(false);
    const unlinked = historyData(ROWS.filter((row) => row.defillamaSlug !== 'kinetiq'), PROJECTS, COPY);
    expect(unlinked).toMatchObject({ withoutPoint: 0 });
    expect(unlinked.peaks).toHaveLength(data.peaks.length - 1);
  });
});

describe('the weeks', () => {
  const data = historyData(ROWS, PROJECTS, COPY);

  it('ends on the last stored day and counts each change in HYPE, by a plain recount', () => {
    expect(data.weekDays).toHaveLength(13);
    expect([data.weekDays[0], data.weekDays[12]]).toEqual(['2026-10-05', TO]);
    const row = data.weeks.find((entry) => entry.title === 'HyperLend')!;
    expect(row.changes).toHaveLength(12);
    // The recording starts on 26 November: the four last weeks have both ends, the others say nothing.
    expect(row.changes.slice(0, 8)).toEqual(Array(8).fill(null));
    for (const [from, to, index] of [['2026-11-30', '2026-12-07', 8], ['2026-12-21', TO, 11]] as const) {
      const before = (day: string) => closeOf.get(new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10))!;
      expect(row.changes[index]).toBeCloseTo((valueOn('hyperlend', to)! / before(to)) / (valueOn('hyperlend', from)! / before(from)) - 1, 12);
    }
    expect(data.weeks.map((entry) => entry.usd[12]!)).toEqual([...data.weeks.map((entry) => entry.usd[12]!)].sort((a, b) => b - a));
  });

  it('has no change under the floor, and none without a price of HYPE', () => {
    expect(data.weeks.some((row) => row.title === 'Blueberry')).toBe(false);
    const unpriced = historyCopy(readOf(), new Map(), READ_AT);
    expect(historyData(ROWS, PROJECTS, unpriced).weeks).toEqual([]);
    const block = overview(unpriced).history;
    expect(block).toMatchObject({ status: 'partial', source: [], reasons: [PROJECTS_REASON.HISTORY_NO_HYPE] });
    expect(block.data?.peaks.length).toBeGreaterThan(10);
  });
});

describe('the change over 7 days', () => {
  it('is the one of the stored days: the index said -47.2 % for a project that lost 4.4 %', () => {
    const { to, of } = weekChanges(COPY, READ_AT);
    expect(to).toBe(TO);
    for (const [slug, percent] of [['liminal', -4.4], ['kinetiq', 2.6], ['hyperlend', 5.1]] as const) {
      const change = of(slug).change7d!;
      expect(change).toBeCloseTo(valueOn(slug, TO)! / valueOn(slug, '2026-12-21')! - 1, 12);
      expect(Math.round(change * 1000) / 10).toBe(percent);
      // The same two days as the last week of the list.
      const week = historyData(ROWS, PROJECTS, COPY).weeks.find((row) => row.projectId === PROJECTS[slug])!;
      expect(change).toBe(week.usd[12]! / week.usd[11]! - 1);
    }
    expect(of(null)).toEqual({ change7d: null, change7dGap: 'not_stored' });
    expect(of('no-such-series')).toEqual({ change7d: null, change7dGap: 'not_stored' });
    expect(of('primefi')).toEqual({ change7d: null, change7dGap: 'small_before' });
  });
});

describe('the block', () => {
  it('names Hyperliquid for the price, turns stale after three days, and says why it has nothing', () => {
    const answer = overview(COPY);
    expect(projectsOverviewSchema.safeParse(answer).success).toBe(true);
    expect(answer.history).toMatchObject({ status: 'ok', readAt: READ_AT, source: ['hyperliquid'], reasons: [] });
    expect(overview(COPY, Date.parse('2026-12-31T00:00:01Z')).history).toMatchObject({ status: 'stale', reasons: [PROJECTS_REASON.HISTORY_STALE] });
    expect(overview(null).history).toMatchObject({ status: 'unavailable', reasons: [PROJECTS_REASON.HISTORY_NO_DAYS] });
    const noCopy = buildProjectsOverview({ directory: { readAt: READ_AT, rows: ROWS, categories: [] }, index: null, moves: null, history: COPY, publicGoodsApproved: 0, now: READ_AT });
    expect(noCopy.history).toMatchObject({ status: 'unavailable', reasons: [PROJECTS_REASON.MOVES_NO_COPY] });
  });
});

describe('the line of one project', () => {
  it('has a slot a day, a hole where the index has none, and its count in HYPE', () => {
    const line = projectHistoryData(STORED['pear-protocol'].filter((row) => row.day !== '2026-12-10'), PRICES)!;
    expect(projectHistorySchema.safeParse(line).success).toBe(true);
    expect([line.days[0], line.days[line.days.length - 1], line.days.length]).toEqual(['2026-11-27', TO, 32]);
    const hole = line.days.indexOf('2026-12-10');
    expect([line.tvlUsd[hole], line.inHype[hole]]).toEqual([null, null]);
    expect(line.inHype[31]).toBeCloseTo(valueOn('pear-protocol', TO)! / closeOf.get('2026-12-27')!, 10);
    expect(projectHistoryData(STORED.kinetiq.slice(0, 1), PRICES)).toBeNull();
  });
});

describe('the reads', () => {
  const ttlOf = (value: unknown) => (cacheService.getOrSet as jest.Mock).mock.calls[0][2](value);
  beforeEach(() => jest.clearAllMocks());

  it('keeps a whole copy an hour, one without days or prices five minutes', async () => {
    jest.spyOn(ProjectTvlDayRepository.prototype, 'readSpans').mockImplementation(async (daysOf) => (daysOf(TO), readOf()));
    (redisService.get as jest.Mock).mockResolvedValue(JSON.stringify({ readAt: READ_AT, data: { hype: HYPE_CLOSES } }));
    const copy = (await loadHistory())!;
    // The recorded closes start on 24 November, so the first weeks have no price.
    expect(copy).toMatchObject({ to: TO, usd: COPY.usd, hype: COPY.hype });
    expect(ttlOf(copy)).toBe(PROJECTS_HISTORY_EMPTY_TTL_S);
    expect(ttlOf({ ...copy, hype: copy.hype.map(() => 60) })).toBe(PROJECTS_HISTORY_TTL_S);
    expect(ttlOf(null)).toBe(PROJECTS_HISTORY_EMPTY_TTL_S);
  });

  it('reads one series with the closes held, and without them still gives its dollars', async () => {
    jest.spyOn(ProjectTvlDayRepository.prototype, 'readDays').mockResolvedValue(STORED.kinetiq);
    (redisService.get as jest.Mock).mockRejectedValue(new Error('redis down'));
    const { history } = await loadSeries('kinetiq');
    expect(history?.tvlUsd.every((value) => value !== null)).toBe(true);
    expect(history?.inHype.every((value) => value === null)).toBe(true);
  });
});
