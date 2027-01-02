/**
 * What the two Projects answers read again while the stored days cannot be read: the failed read, every 30 seconds, and
 * not the whole directory with it. The rows are MADE UP; the cache is a map that follows the clock of the test.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/defillama/defillama-context.service', () => ({ DefiLlamaContextService: {} }));
const clock = { now: Date.parse('2027-01-02T10:00:00Z') };
const held = new Map<string, { value: unknown; until: number }>();
jest.mock('../../../src/core/cache.service', () => ({
  cacheService: {
    getOrSet: async (key: string, read: () => Promise<unknown>, ttl: number | ((value: unknown) => number)) => {
      const copy = held.get(key);
      if (copy && copy.until > clock.now) return copy.value;
      const value = await read();
      held.set(key, { value, until: clock.now + (typeof ttl === 'function' ? ttl(value) : ttl) * 1000 });
      return value;
    },
  },
}));
const findMany = jest.fn(async () => [{ id: 1, title: 'Lender', desc: 'd', logo: '', website: null, token: null, twitter: null, discord: null, telegram: null, createdAt: new Date(0), updatedAt: new Date(0), defillamaSlug: 'lender', categories: [] }]);
jest.mock('../../../src/core/prisma.content.service', () => ({ prismaContent: { project: { findMany: () => findMany() }, category: { findMany: async () => [] }, publicGood: { count: async () => 0 } } }));

import { ProjectsCatalogueService } from '../../../src/services/projects/projects.catalogue.service';
import type { HistoryCopy } from '../../../src/services/projects/projects.history';
import type { IndexRead } from '../../../src/services/projects/projects.overview';
import { loadDirectory, ProjectsOverviewService } from '../../../src/services/projects/projects.overview.service';

const index: IndexRead = { readAt: clock.now, stale: false, snapshot: [], metrics: [] };
const stored: HistoryCopy = { readAt: clock.now, to: '2027-01-01', spans: [], weekDays: ['2026-12-25', '2027-01-01'], usd: {}, hype: [60, 61] };
const loadHistory = jest.fn(async (): Promise<HistoryCopy | null> => stored);
const shared = { readDirectory: loadDirectory, readIndex: async () => index, loadHistory, now: () => clock.now };
const query = { q: '', category: null, data: 'all', sort: 'name', page: 1, limit: 50 } as const;
/** Both pages asked every five seconds for ten minutes. */
const tenMinutes = async () => {
  const [catalogue, overview] = [new ProjectsCatalogueService({ ...shared, loadSeries: async () => ({ readAt: clock.now, history: null }) }), new ProjectsOverviewService({ ...shared, loadMoves: async () => null, countApprovedPublicGoods: async () => 0 })];
  let oldest = 0;
  for (let second = 0; second < 600; second += 5) {
    const list = JSON.parse((await catalogue.directory(query))!.json).data;
    const page = JSON.parse((await overview.get())!.json).data;
    for (const at of [list.asOf.directoryAt, page.asOf.directoryAt]) oldest = Math.max(oldest, clock.now - at);
    clock.now += 5_000;
  }
  return { directoryReads: findMany.mock.calls.length, historyReads: loadHistory.mock.calls.length, oldestS: oldest / 1000 };
};

beforeEach(() => {
  held.clear();
  jest.clearAllMocks();
  jest.spyOn(Date, 'now').mockImplementation(() => clock.now);
});
afterEach(() => jest.restoreAllMocks());

it('reads the directory once per five minutes for both pages', async () => {
  const { directoryReads, oldestS } = await tenMinutes();
  expect(directoryReads).toBe(2);
  expect(oldestS).toBeLessThanOrEqual(330);
});

it('reads it no more often while the stored days cannot be read, and still looks for them every 30 seconds', async () => {
  loadHistory.mockRejectedValue(new Error('down'));
  const { directoryReads, historyReads, oldestS } = await tenMinutes();
  expect(directoryReads).toBe(2);
  expect(historyReads).toBe(40);
  expect(oldestS).toBeLessThanOrEqual(330);
});
