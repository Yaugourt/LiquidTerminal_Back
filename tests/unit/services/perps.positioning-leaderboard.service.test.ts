/** The two ranking views: what they compute (and from where), that they are computed only while asked, and their switches. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));
jest.mock('../../../src/services/indexer/indexer-users.service', () => ({ IndexerUsersService: { getInstance: () => ({}) } }));
jest.mock('../../../src/services/indexer/indexer-hip3.service', () => ({ IndexerHip3Service: { getInstance: () => ({}) } }));

import { POSITIONING_HIP3_VIEW_KEY, positioningLeaderboardViewKey } from '../../../src/constants/perps.positioning';
import { PerpsPositioningLeaderboardService, type PositioningLeaderboardDeps } from '../../../src/services/perps/perps.positioning-leaderboard.service';
import { hip3LeaderboardViewOf, leaderboardViewOf } from '../../../src/services/perps/perps.positioning';
import { HIP3_RANKING_ROWS, RANKING_30D_PNL, RANKING_7D_VOLUME } from '../../fixtures/perps/positioning-inputs';

function harness() {
  const register = jest.fn();
  const peek = jest.fn(async () => null);
  const getLeaderboardWindow = jest.fn(async () => RANKING_7D_VOLUME);
  const getLeaderboard = jest.fn(async () => HIP3_RANKING_ROWS);
  const deps = { sources: { users: { getLeaderboardWindow }, hip3: { getLeaderboard } }, scheduler: { register, peek }, copies: { getMembers: async () => null }, now: () => 0 } as unknown as PositioningLeaderboardDeps;
  return { service: new PerpsPositioningLeaderboardService(deps), register, peek, getLeaderboardWindow, getLeaderboard };
}

beforeEach(() => {
  for (const name of ['PERPS_POSITIONING_ENABLED', 'PERPS_POSITIONING_LEADERBOARD_ENABLED', 'PERPS_POSITIONING_HIP3_LEADERBOARD_ENABLED']) delete process.env[name];
});

describe('the views', () => {
  it('are never kept warm: computed only while the ranking is asked for', () => {
    const { service } = harness();
    expect(service.view('7d', 'pnl').cadence).toMatchObject({ idleS: 0 });
    expect(service.hip3View().cadence).toMatchObject({ idleS: 0, activeS: 120 });
  });

  it('read one page of 100 rows through the cached service of the /indexer route (the same Redis key), for the window and the order', async () => {
    const { service, getLeaderboardWindow } = harness();
    const view = await service.view('30d', 'pnl').compute();
    expect(getLeaderboardWindow).toHaveBeenCalledTimes(1);
    expect(getLeaderboardWindow).toHaveBeenCalledWith({ window: '30d', by: 'pnl', page: 1, limit: 100 });
    expect(view.rows).toHaveLength(12);
    expect(service.view('7d', 'volume').key).toBe(positioningLeaderboardViewKey('7d', 'volume'));
  });

  it('read the HIP-3 ranking with no parameter, the call the /indexer route makes with none', async () => {
    const { service, getLeaderboard } = harness();
    const view = await service.hip3View().compute();
    expect(getLeaderboard).toHaveBeenCalledWith({});
    expect(view.rows[0].rank).toBe(1);
    expect(service.hip3View().key).toBe(POSITIONING_HIP3_VIEW_KEY);
  });

  it('throw on an empty or garbled answer, so the scheduler keeps the last good value', async () => {
    const { service, getLeaderboardWindow, getLeaderboard } = harness();
    getLeaderboardWindow.mockResolvedValueOnce({ rows: [], total: 0 }).mockResolvedValueOnce({ rows: [{ nope: 1 }], total: 1 });
    await expect(service.view('7d', 'pnl').compute()).rejects.toThrow();
    await expect(service.view('7d', 'pnl').compute()).rejects.toThrow();
    getLeaderboard.mockResolvedValueOnce([] as never).mockResolvedValueOnce({ message: 'error' } as never);
    await expect(service.hip3View().compute()).rejects.toThrow();
    await expect(service.hip3View().compute()).rejects.toThrow();
  });

  it('let a request through to the scheduler without computing anything', async () => {
    const { service, peek, getLeaderboardWindow, getLeaderboard } = harness();
    expect(await service.get('7d', 'pnl')).toEqual({ kind: 'unavailable' });
    expect(await service.getHip3()).toEqual({ kind: 'unavailable' });
    expect(peek).toHaveBeenCalledTimes(2);
    expect(getLeaderboardWindow).not.toHaveBeenCalled();
    expect(getLeaderboard).not.toHaveBeenCalled();
  });
});

describe('registration and switches', () => {
  it('registers six ranking views and the HIP-3 one by default', () => {
    const { service, register } = harness();
    service.registerDefaults();
    const keys = register.mock.calls.map(([view]) => (view as { key: string }).key);
    expect(keys).toHaveLength(7);
    expect(new Set(keys).size).toBe(7);
    expect(keys).toContain(POSITIONING_HIP3_VIEW_KEY);
  });

  it('registers no HIP-3 view when its own switch is off, the six others still', () => {
    process.env.PERPS_POSITIONING_HIP3_LEADERBOARD_ENABLED = 'false';
    const { service, register } = harness();
    service.registerDefaults();
    expect(register).toHaveBeenCalledTimes(6);
  });

  it('registers only the HIP-3 view when the six are switched off, and nothing when the page is', () => {
    process.env.PERPS_POSITIONING_LEADERBOARD_ENABLED = 'false';
    const first = harness();
    first.service.registerDefaults();
    expect(first.register).toHaveBeenCalledTimes(1);
    delete process.env.PERPS_POSITIONING_LEADERBOARD_ENABLED;
    process.env.PERPS_POSITIONING_ENABLED = 'false';
    const second = harness();
    second.service.registerDefaults();
    expect(second.register).not.toHaveBeenCalled();
  });
});

describe('the rows', () => {
  it('lower-case the address, keep the fields the page shows, and null a field the provider left out', () => {
    const view = leaderboardViewOf({ rows: [{ user: '0xABC', rank: 3, total_volume: 10, realized_pnl: 2, fees: 1, total_pnl: 1 }, { garbage: true }], total: null });
    expect(view.total).toBeNull();
    expect(view.rows).toEqual([{ rank: 3, address: '0xabc', volumeUsd: 10, realizedPnlUsd: 2, feesUsd: 1, netPnlUsd: 1, fills: 0, trades: 0, wins: 0, losses: 0, winRate: null, pnlPct: null, unrealizedPnlUsd: null }]);
  });

  it('give no open result for a 0 next to an empty main perps account, and no account value at all', () => {
    const base = { total_volume: 10, realized_pnl: 2, fees: 1, total_pnl: 1 };
    const view = leaderboardViewOf({
      rows: [
        { ...base, user: '0x1', rank: 1, account_value: 0, unrealized_pnl: 0 },
        { ...base, user: '0x2', rank: 2, account_value: 0, unrealized_pnl: -4 },
        { ...base, user: '0x3', rank: 3, account_value: 900, unrealized_pnl: 0 },
      ],
      total: 3,
    });
    expect(view.rows.map((row) => row.unrealizedPnlUsd)).toEqual([null, -4, 0]);
    for (const row of view.rows) expect(row).not.toHaveProperty('accountValueUsd');
  });

  it('read the recorded ranking: 100 rows ranked from 1, the number of addresses ranked', () => {
    const view = leaderboardViewOf(RANKING_30D_PNL);
    expect(view.total).toBe(RANKING_30D_PNL.total);
    expect(view.rows.map((row) => row.rank)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  it('read the HIP-3 rows as the provider names them, ranked by their order, from a list or from an envelope', () => {
    const rows = [{ trader: '0xAA', total_volume: 5, total_fees: 1, total_trades: 3, pnl_realized: -2 }];
    expect(hip3LeaderboardViewOf(rows).rows).toEqual([{ rank: 1, address: '0xaa', volumeUsd: 5, feesUsd: 1, trades: 3, realizedPnlUsd: -2 }]);
    expect(hip3LeaderboardViewOf({ data: rows }).rows).toHaveLength(1);
  });
});
