/**
 * The ranking views on the REAL view scheduler (Redis faked): nothing is computed until a request asks, a request
 * only peeks, the computation then goes through the provider services once, and a ranking nobody asks for again is
 * not recomputed.
 */
const mockStore = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    isHealthy: () => true,
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string) => void mockStore.set(key, value),
    getClient: () => ({
      get: async (key: string) => mockStore.get(key) ?? null,
      set: async (key: string, value: string, _ex: string, _ttl: number, nx?: string) => {
        if (nx === 'NX' && mockStore.has(key)) return null;
        mockStore.set(key, value);
        return 'OK';
      },
      eval: async (script: string, _n: number, key: string, token: string) => {
        if (mockStore.get(key) !== token) return 0;
        if (script.includes("'del'")) mockStore.delete(key);
        return 1;
      },
    }),
  },
}));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/indexer/indexer-users.service', () => ({ IndexerUsersService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/indexer/indexer-hip3.service', () => ({ IndexerHip3Service: { getInstance: () => ({}) } }));

import { ViewScheduler } from '../../../src/core/viewScheduler';
import { PerpsPositioningLeaderboardService } from '../../../src/services/perps/perps.positioning-leaderboard.service';
import { HIP3_RANKING_ROWS, MEMBERS, RANKING_7D_VOLUME } from '../../fixtures/perps/positioning-inputs';

const T0 = Date.parse('2026-12-08T09:00:00.000Z');

describe('the ranking views on the view scheduler', () => {
  let scheduler: ViewScheduler;
  const getLeaderboardWindow = jest.fn(async () => RANKING_7D_VOLUME);
  const getLeaderboard = jest.fn(async () => HIP3_RANKING_ROWS);
  let service: PerpsPositioningLeaderboardService;

  beforeEach(() => {
    jest.useFakeTimers({ now: T0 });
    mockStore.clear();
    getLeaderboardWindow.mockClear();
    getLeaderboard.mockClear();
    (ViewScheduler as unknown as { instance?: ViewScheduler }).instance = undefined;
    scheduler = ViewScheduler.getInstance();
    service = new PerpsPositioningLeaderboardService({
      sources: { users: { getLeaderboardWindow } as never, hip3: { getLeaderboard } as never },
      scheduler,
      copies: { getMembers: async () => MEMBERS },
      now: () => Date.now(),
    });
    service.registerDefaults();
    scheduler.start();
  });
  afterEach(() => {
    scheduler.stop();
    jest.useRealTimers();
  });

  it('computes nothing while nobody asks, even after hours', async () => {
    await jest.advanceTimersByTimeAsync(3 * 3_600_000);
    expect(getLeaderboardWindow).not.toHaveBeenCalled();
    expect(getLeaderboard).not.toHaveBeenCalled();
  });

  it('answers "not yet" to the first request, which only marks the ranking watched, then serves the computed ranking with one provider read', async () => {
    expect(await service.get('7d', 'volume')).toEqual({ kind: 'unavailable' });
    expect(getLeaderboardWindow).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(getLeaderboardWindow).toHaveBeenCalledTimes(1);
    expect(getLeaderboardWindow).toHaveBeenCalledWith({ window: '7d', by: 'volume', page: 1, limit: 100 });
    const second = await service.get('7d', 'volume');
    expect(second.kind).toBe('ok');
    if (second.kind === 'ok') expect(JSON.parse(second.answer.json).data.ranking.data.rows).toHaveLength(12);
    // the five others were never asked, so never computed
    expect(getLeaderboardWindow).toHaveBeenCalledTimes(1);
    expect(getLeaderboard).not.toHaveBeenCalled();
  });

  it('recomputes a watched ranking once an hour (the provider is read again), and the HIP-3 one every 2 minutes', async () => {
    await service.get('7d', 'volume');
    await service.getHip3();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(getLeaderboardWindow).toHaveBeenCalledTimes(1);
    expect(getLeaderboard).toHaveBeenCalledTimes(1);
    // keep asking, so that both stay watched
    for (let minute = 1; minute <= 62; minute++) {
      await jest.advanceTimersByTimeAsync(60_000);
      await service.get('7d', 'volume');
      await service.getHip3();
    }
    expect(getLeaderboardWindow.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(getLeaderboardWindow.mock.calls.length).toBeLessThanOrEqual(3);
    // 62 minutes of a 2-minute period: about 31 computations
    expect(getLeaderboard.mock.calls.length).toBeGreaterThanOrEqual(28);
    expect(getLeaderboard.mock.calls.length).toBeLessThanOrEqual(34);
  });

  it('stops recomputing a ranking nobody asks for any more', async () => {
    await service.get('7d', 'volume');
    await jest.advanceTimersByTimeAsync(5_000);
    expect(getLeaderboardWindow).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(4 * 3_600_000);
    expect(getLeaderboardWindow).toHaveBeenCalledTimes(1);
  });
});
