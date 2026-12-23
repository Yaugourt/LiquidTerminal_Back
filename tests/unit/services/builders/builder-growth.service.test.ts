import { BuilderGrowthService } from '../../../../src/services/builders/builder-growth.service';
import { prismaHistorical } from '../../../../src/core/prisma.historical.service';
import { redisService } from '../../../../src/core/redis.service';

jest.mock('../../../../src/core/prisma.historical.service', () => ({
  prismaHistorical: {
    builderTracked: { count: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    builderDaily: { upsert: jest.fn() },
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn(),
  },
}));
jest.mock('../../../../src/core/redis.service', () => ({ redisService: { get: jest.fn(), set: jest.fn() } }));
jest.mock('../../../../src/core/cache.service', () => ({ cacheService: { invalidateByPattern: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../../../../src/clients/hypedexer/rest/builders/builders-indexer.client', () => ({ HypeDexerBuildersIndexerClient: { getInstance: () => ({}) } }));
jest.mock('../../../../src/clients/hypedexer/rest/builders/builders-list-poller.client', () => ({ HLIndexerBuildersClient: { getInstance: () => ({}) } }));

const LARGE = '0xb84168cf3be63c6b8dad05ff5d755e97432ff80b';
const SMALL = '0x1924b8561eef20e70ede628a296175d358be80e5';
const tracked = prismaHistorical.builderTracked as unknown as { count: jest.Mock; findMany: jest.Mock; update: jest.Mock };

/** Files the public host holds: `address/YYYYMMDD` to its publication time. */
function host(files: Record<string, string>): jest.Mock {
  return jest.fn(async (url: string) => {
    const key = url.split('/builder_fills/')[1].replace('.csv.lz4', '');
    const at = files[key];
    return { ok: at !== undefined, status: at === undefined ? 403 : 500, headers: new Headers(at === undefined ? {} : { 'last-modified': new Date(at).toUTCString() }) };
  });
}

/** Days each builder's cursor was moved to, in order. */
const cursors = (): string[] => tracked.update.mock.calls.flatMap(([a]) => (a.data.cursor ? [`${a.where.id}:${a.data.cursor.toISOString().slice(0, 10)}`] : []));

describe('BuilderGrowthService, a day published late', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    tracked.count.mockResolvedValue(2);
    tracked.update.mockResolvedValue({});
    // Discovery and the daily list of leaders are not due.
    (redisService.get as jest.Mock).mockImplementation(async () => String(Date.now()));
    (redisService.set as jest.Mock).mockResolvedValue('OK');
    tracked.findMany.mockImplementation(async (q: { take?: number }) =>
      q.take ? [{ address: LARGE }] : [{ id: 2, address: SMALL, cursor: new Date('2026-12-12T00:00:00Z') }]
    );
  });
  afterEach(() => jest.useRealTimers());

  it('leaves the cursor where it is while the day has no file yet', async () => {
    jest.setSystemTime(new Date('2026-12-14T09:00:00Z'));
    global.fetch = host({ [`${LARGE}/20261212`]: '2026-12-14T07:28:23Z' }) as unknown as typeof fetch;
    await BuilderGrowthService.getInstance().runOnce();
    expect(cursors()).toEqual([]);
  });

  it('counts a missing file as a day without fills only once the day is published', async () => {
    jest.setSystemTime(new Date('2026-12-15T09:00:00Z'));
    global.fetch = host({ [`${LARGE}/20261213`]: '2026-12-15T07:29:51Z' }) as unknown as typeof fetch;
    await BuilderGrowthService.getInstance().runOnce();
    expect(cursors()).toEqual(['2:2026-12-13']);
    expect(redisService.set).toHaveBeenCalledWith('builder-growth:published-day', '2026-12-13', expect.any(Number));
  });

  it('ingests nothing when the host answers nobody', async () => {
    jest.setSystemTime(new Date('2026-12-15T09:00:00Z'));
    global.fetch = jest.fn().mockRejectedValue(new Error('network')) as unknown as typeof fetch;
    await BuilderGrowthService.getInstance().runOnce();
    expect(cursors()).toEqual([]);
  });
});
