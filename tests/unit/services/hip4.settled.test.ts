/**
 * The blocks of the Settled tab, on the results the tracker stored from the recorded readings (the provider's 896 and the
 * recorded departures), and the reader that holds them.
 */
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { HIP4_DAY_MS, HIP4_SETTLED_PROVIDER_LATE_MS, HIP4_SETTLED_READ_MEMO_MS, HIP4_SETTLED_STALE_AFTER_MS } from '../../../src/constants/hip4';
import { hip4SettledSchema, type Hip4SettledRow } from '../../../src/contracts/hip4/settled';
import { HIP4_REASON } from '../../../src/contracts/hip4/status';
import { buildHip4Settled, hip4SettledDeployers, medianOf, sortResults, type Hip4SettledInput, type Hip4SettledQuery, type Hip4SettledView } from '../../../src/services/hip4/hip4.settled';
import { Hip4SettledReader } from '../../../src/services/hip4/hip4.settled.reader';
import { Hip4SettledStore } from '../../../src/services/hip4/hip4.settled-store';
import { FakeSettledIo, READINGS, RECORDED_RESULTS, trackerHarness, type TrackerHarness } from '../../fixtures/hip4/settled';

const QUERY: Hip4SettledQuery = { category: null, deployer: null, result: null, detail: null, q: null, sort: 'settled', dir: null, page: 1, size: 25 };
const HOUR = 3600_000;

let harness: TrackerHarness;
let view: Hip4SettledView;

beforeAll(async () => {
  harness = trackerHarness();
  harness.provider.rows = RECORDED_RESULTS;
  await harness.run(10 * 60_000);
  await harness.read(READINGS.second());
  await harness.run(HOUR);
  view = (await new Hip4SettledReader(new Hip4SettledStore(harness.io), () => harness.clock.now).get())!;
});

function input(over: Partial<Hip4SettledInput> = {}): Hip4SettledInput {
  const { copy, digest, contextsAt } = READINGS.second();
  // Just after the last reading the tracker followed, with a provider read in the hour.
  const now = view.head.listedAt! + 1_000;
  return { copy, digest, contextsAt, view: { ...view, head: { ...view.head, providerAt: now } }, enabled: true, now, ...over };
}

const build = (query: Partial<Hip4SettledQuery> = {}, over: Partial<Hip4SettledInput> = {}) => hip4SettledSchema.parse(buildHip4Settled(input(over), { ...QUERY, ...query }));

describe('the figures over every result held', () => {
  it('counts each result once and takes the median delay of those with a provider instant and a closing time', () => {
    const glance = build().glance.data!;
    const detected = view.rows.filter((row) => row.settledAtSource === 'detected').length;
    expect(detected).toBeGreaterThan(10);
    expect(glance.results).toBe(view.rows.length);
    expect(glance.bySource).toEqual({ provider: view.rows.length - detected, detected });
    expect(glance.byKind.yes + glance.byKind.no + glance.byKind.fraction).toBe(glance.results);
    expect(glance.delay).toEqual({ medianMs: 12_220, maxMs: 34_455, of: 441 });
    expect(glance.coverage).toMatchObject({ followedSince: READINGS.first().copy!.readAt, pending: view.head.pending, unread: 0 });
    expect(glance.coverage.since).toBe(Math.min(...view.rows.map((row) => row.settledAt)));
  });

  it('gives every day from the first to the reading, those a gap covers marked partial', () => {
    const { days, glance } = build();
    const points = days.data!.points;
    expect(points.every((point, at) => at === 0 || point.at - points[at - 1].at === HIP4_DAY_MS)).toBe(true);
    expect(points.reduce((sum, point) => sum + point.yes + point.no + point.fraction, 0)).toBe(view.rows.length);
    expect(points[points.length - 1].at).toBe(Date.UTC(2026, 11, 8));
    // The gap runs from the 7th 08:56 to the 8th 00:10.
    expect(points.filter((point) => point.partial).map((point) => new Date(point.at).getUTCDate())).toEqual([7, 8]);
    expect(glance.data!.last7d).toBe(points.slice(-7).reduce((sum, point) => sum + point.yes + point.no + point.fraction, 0));
  });

  it('breaks the results down, every registry entry shown even without one', () => {
    const { breakdown, glance } = build();
    const data = breakdown.data!;
    const sum = (groups: Array<{ results: number }>) => groups.reduce((total, group) => total + group.results, 0);
    for (const groups of [data.byDetail, data.byCategory, data.byDeployer]) expect(sum(groups)).toBe(glance.data!.results);
    expect(data.byDetail.map((group) => group.detail).sort()).toEqual(['none', 'price']);
    const registry = READINGS.second().digest!.registry;
    expect(registry.every((name) => data.byDeployer.some((group) => group.deployer === name && group.inRegistry))).toBe(true);
    expect(data.byDeployer.find((group) => group.deployer === 'protocol')).toMatchObject({ inRegistry: false });
  });

  it('lists the markets past their closing time, the longest wait first', () => {
    const { copy: read, digest } = READINGS.third();
    // The same list read ten days later: what was to close by then is waiting.
    const copy = { ...read!, readAt: read!.readAt + 10 * HIP4_DAY_MS };
    const awaiting = build({}, { copy, digest, contextsAt: null }).awaiting.data!;
    expect(awaiting.marketsOpen).toBe(digest!.markets.length);
    expect(awaiting.total).toBe(digest!.markets.filter((market) => market.closesAt !== null && market.closesAt <= copy.readAt).length);
    expect(awaiting.total).toBeGreaterThan(0);
    expect(awaiting.rows.map((row) => row.waitMs)).toEqual(awaiting.rows.map((row) => copy.readAt - row.closesAt!).sort((a, b) => b - a));
  });
});

describe('the table', () => {
  it.each([
    ['category', { category: 'recurring' as const }, (row: Hip4SettledRow) => row.category === 'recurring'],
    ['deployer', { deployer: 'out' }, (row: Hip4SettledRow) => row.deployer === 'out'],
    ['result', { result: 'no' as const }, (row: Hip4SettledRow) => row.result.kind === 'no'],
    ['detail', { detail: 'none' as const }, (row: Hip4SettledRow) => row.detail === 'none'],
    ['search', { q: 'HYPE above' }, (row: Hip4SettledRow) => (row.title ?? '').startsWith('HYPE above')],
  ])('filters by %s, and counts each facet over the other filters', (_name, filter, matches) => {
    const table = build(filter).table.data!;
    const found = view.rows.filter(matches);
    expect(table.total).toBe(found.length);
    expect(table.rows.every(matches)).toBe(true);
    const facet = Object.keys(filter)[0];
    if (facet !== 'q') expect(table.counts[facet as 'category'].all).toBe(view.rows.length);
    if (facet !== 'result') expect(table.counts.result.all).toBe(found.length);
  });

  it.each(['settled', 'closes', 'delay'] as const)('sorts by %s in both directions, the rows without it last', (sort) => {
    const measure = (row: Hip4SettledRow) => (sort === 'settled' ? row.settledAt : sort === 'closes' ? row.closesAt : row.delayMs);
    for (const dir of ['asc', 'desc'] as const) {
      const sorted = sortResults(view.rows, sort, dir).map(measure);
      const known = sorted.filter((value): value is number => value !== null);
      expect(sorted.slice(0, known.length)).toEqual(known);
      expect(known).toEqual([...known].sort((a, b) => (dir === 'asc' ? a - b : b - a)));
    }
  });

  it('breaks ties the same way whatever the order the rows came in', () => {
    const ids = (rows: readonly Hip4SettledRow[]) => sortResults(rows, 'delay', 'desc').map((row) => row.outcomeId);
    expect(ids([...view.rows].reverse())).toEqual(ids(view.rows));
  });

  it('pages, a page past the last being the last', () => {
    const last = Math.ceil(view.rows.length / 100);
    const table = build({ size: 100, page: 999 }).table.data!;
    expect([table.page, table.rows.length, table.sort, table.dir]).toEqual([last, view.rows.length - (last - 1) * 100, 'settled', 'desc']);
    expect(build({ q: 'nothing at all' }).table.data).toMatchObject({ total: 0, page: 1, rows: [] });
  });

  it('knows the deployers of the registry, protocol and the names results carry', () => {
    const rows = [{ ...view.rows[0], deployer: 'gone' }];
    expect(hip4SettledDeployers(['out'], rows)).toEqual(['out', 'protocol', 'gone']);
  });
});

describe('the state of the blocks', () => {
  const states = (answer: ReturnType<typeof build>) => ['glance', 'days', 'breakdown', 'table'].map((name) => answer[name as 'glance'].status);

  it('is ok with a tracker that follows and a provider read lately', () => {
    const answer = build();
    expect(states(answer)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(answer.glance.source).toEqual(['hyperliquid', 'hypedexer']);
    expect(answer.glance.readAt).toBe(view.head.listedAt);
  });

  it.each([
    ['the tracker switched off', { enabled: false, view: null }, 'unavailable', HIP4_REASON.SETTLEMENTS_OFF],
    ['no store', { view: null }, 'unavailable', HIP4_REASON.SETTLEMENTS_NO_COPY],
  ])('says %s, and still lists the markets waiting', (_name, over, status, reason) => {
    const answer = build({}, over);
    expect(states(answer)).toEqual([status, status, status, status]);
    expect(answer.table.reasons).toEqual([reason]);
    expect(answer.awaiting.status).not.toBe('unavailable');
  });

  it('is stale when the list has not been followed for three minutes', () => {
    const answer = build({}, { now: view.head.listedAt! + HIP4_SETTLED_STALE_AFTER_MS + 1 });
    expect(states(answer)).toEqual(['stale', 'stale', 'stale', 'stale']);
    expect(answer.glance.reasons).toEqual([HIP4_REASON.SETTLEMENTS_STALE]);
  });

  it('is partial while the history is read, and when the provider has not been read for three hours', () => {
    const now = view.head.listedAt! + 1_000;
    const seeding = build({}, { view: { ...view, head: { ...view.head, seeded: false } } });
    expect([seeding.glance.status, seeding.glance.reasons]).toEqual(['partial', [HIP4_REASON.SETTLEMENTS_SEEDING]]);
    const late = build({}, { view: { ...view, head: { ...view.head, providerAt: now - HIP4_SETTLED_PROVIDER_LATE_MS - 1 } } });
    expect([late.days.status, late.days.reasons]).toEqual(['partial', [HIP4_REASON.SETTLEMENTS_PROVIDER_LATE]]);
  });

  it('serves the results without the market list, the registry and the waiting markets missing', () => {
    const answer = build({}, { copy: null, digest: null, contextsAt: null });
    expect([answer.glance.status, answer.awaiting.status, answer.breakdown.status, answer.table.status]).toEqual(['ok', 'unavailable', 'partial', 'partial']);
    expect(answer.asOf).toEqual({ marketsAt: null, contextsAt: null, templatesAt: null });
  });

  it('has no median for no value and takes the mean of the two middle ones', () => {
    expect([medianOf([]), medianOf([3]), medianOf([1, 2]), medianOf([9, 1, 5])]).toEqual([null, 3, 2, 5]);
  });
});

describe('Hip4SettledReader', () => {
  it('reads again after its memo, keeps what it holds while Redis fails, and says null for an empty store', async () => {
    let now = 1_000_000;
    const reader = new Hip4SettledReader(new Hip4SettledStore(harness.io), () => now);
    const read = jest.spyOn(harness.io, 'read');
    const first = await reader.get();
    await reader.get();
    expect(read).toHaveBeenCalledTimes(2);
    now += HIP4_SETTLED_READ_MEMO_MS;
    expect(await reader.get()).toBe(first);
    harness.io.down = true;
    now += HIP4_SETTLED_READ_MEMO_MS;
    expect(await reader.get()).toBe(first);
    harness.io.down = false;
    read.mockRestore();
    await expect(new Hip4SettledReader(new Hip4SettledStore(new FakeSettledIo())).get()).resolves.toBeNull();
  });
});
