/** What the market alerts keep across a restart, and which Telegram account they reach. */
const mockRedis = new Map<string, string>();
const mockState = { redisDown: false };
const mockSent: { telegramId: string; kind: string }[] = [];
const mockDb = {
  rules: [] as { id: string; userId: number; telegramId: bigint; type: string; name: string; params: unknown }[],
  links: [] as { telegramId: bigint; linkedUserId: number | null }[],
};

jest.mock('../../../src/core/prisma.service', () => ({ prisma: { alertRule: { findMany: jest.fn(async () => mockDb.rules) } } }));
jest.mock('../../../src/core/prisma.telegram.service', () => ({
  prismaTelegram: {
    telegramUser: {
      findMany: jest.fn(async ({ where }: { where: { linkedUserId: { in: number[] } } }) =>
        mockDb.links.filter((l) => l.linkedUserId !== null && where.linkedUserId.in.includes(l.linkedUserId))),
    },
  },
}));
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    mget: jest.fn(async (keys: string[]) => (mockState.redisDown ? null : keys.map((key) => mockRedis.get(key) ?? null))),
    setIfChanged: jest.fn(async (key: string, value: string) => !mockState.redisDown && Boolean(mockRedis.set(key, value))),
    get: jest.fn(async (key: string) => mockRedis.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => void mockRedis.set(key, value)),
    claimKeys: jest.fn(async (keys: string[]) => keys.map((key) => !mockRedis.has(key) && Boolean(mockRedis.set(key, '1')))),
  },
}));
jest.mock('../../../src/websocket/ws.server', () => ({
  InternalWebSocketServer: { getInstance: () => ({ broadcastAlert: (telegramId: string, _message: string, kind: string) => mockSent.push({ telegramId, kind }) }) },
}));
jest.mock('../../../src/services/liquidations/liquidations.ws.service', () => ({
  LiquidationsWebSocketService: { getInstance: () => ({ onProcessedLiquidation: () => () => undefined }) },
}));
const mockCtx = { markPx: '100', prevDayPx: '100', funding: '0.001', openInterest: '1' };
jest.mock('../../../src/clients/hyperliquid/perp/perp.copy', () => ({
  readPerpContextsCopy: async () => ({ contexts: [{ universe: [{ name: 'BTC', maxLeverage: 40 }] }, [mockCtx]], at: Date.now() }),
}));
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: { getInstance: () => ({ getUniverse: async () => null }) },
}));
jest.mock('../../../src/services/revenue/reserve-yield.source', () => ({ readReserveLedger: jest.fn(async () => []) }));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { MarketAlertsService } from '../../../src/services/alerts/market-alerts.service';

const START = 1_800_000_000_000;
const HOUR = 3_600_000;
/** A process: a new instance, with nothing in memory. */
const boot = () => {
  const service = new MarketAlertsService();
  service.start();
  return service;
};

beforeEach(() => {
  jest.useFakeTimers({ now: START });
  mockRedis.clear();
  mockState.redisDown = false;
  mockSent.length = 0;
  mockDb.rules = [{ id: 'r1', userId: 1, telegramId: 42n, type: 'funding', name: 'Funding', params: { coin: null, aprPct: 100 } }];
  mockDb.links = [{ telegramId: 42n, linkedUserId: 1 }];
});
afterEach(() => jest.useRealTimers());

it('does not send a standing condition again after a restart, until its cooldown is over', async () => {
  const first = boot();
  await jest.advanceTimersByTimeAsync(60_000);
  expect(mockSent).toHaveLength(1);
  await first.stop();

  const second = boot();
  await jest.advanceTimersByTimeAsync(60_000);
  expect(mockSent).toHaveLength(1);

  await jest.advanceTimersByTimeAsync(8 * HOUR);
  expect(mockSent).toHaveLength(2);
  await second.stop();
});

it('starts without the stored cooldowns when they cannot be read', async () => {
  mockRedis.set('alerts:market:cooldowns', '{broken');
  const service = boot();
  await jest.advanceTimersByTimeAsync(30_000);
  expect(mockSent).toHaveLength(1);
  await service.stop();
});

it('reaches the Telegram linked now, and nobody once it is unlinked', async () => {
  mockDb.links = [{ telegramId: 42n, linkedUserId: null }, { telegramId: 77n, linkedUserId: 1 }];
  const service = boot();
  await jest.advanceTimersByTimeAsync(30_000);
  expect(mockSent).toEqual([{ telegramId: '77', kind: 'funding' }]);
  await service.stop();

  mockSent.length = 0;
  mockRedis.clear();
  mockDb.links = [{ telegramId: 42n, linkedUserId: 9 }];
  const unlinked = boot();
  await jest.advanceTimersByTimeAsync(30_000);
  expect(mockSent).toEqual([]);
  await unlinked.stop();
});

const FIRED = { 'r1:BTC': START - HOUR };
const stored = () => JSON.parse(mockRedis.get('alerts:market:cooldowns') ?? 'null') as Record<string, number> | null;

it('waits for Redis at the start, and leaves the stored cooldowns whole', async () => {
  mockRedis.set('alerts:market:cooldowns', JSON.stringify(FIRED));
  mockState.redisDown = true;
  const service = boot();
  await jest.advanceTimersByTimeAsync(60_000);
  expect(mockSent).toEqual([]);
  expect(stored()).toEqual(FIRED);

  mockState.redisDown = false;
  await jest.advanceTimersByTimeAsync(60_000);
  expect(mockSent).toEqual([]);
  expect(stored()).toEqual(FIRED);
  // Its rules are live: the alert comes back once its 8 h are over.
  await jest.advanceTimersByTimeAsync(7 * HOUR);
  expect(mockSent).toHaveLength(1);
  await service.stop();
});

it('stores the cooldowns once Redis takes writes again', async () => {
  const service = boot();
  // The first tick fires; Redis stops taking writes before the next one stores it.
  await jest.advanceTimersByTimeAsync(10_500);
  mockState.redisDown = true;
  await jest.advanceTimersByTimeAsync(30_000);
  expect(mockSent).toHaveLength(1);
  expect(Object.keys(stored() ?? {})).toHaveLength(0);
  mockState.redisDown = false;
  await jest.advanceTimersByTimeAsync(10_000);
  expect(Object.keys(stored() ?? {})).toHaveLength(1);
  await service.stop();
});

it('stores what fired since the last tick when it stops', async () => {
  const service = boot();
  await jest.advanceTimersByTimeAsync(10_500);
  expect(mockSent).toHaveLength(1);
  expect(Object.keys(stored() ?? {})).toHaveLength(0);
  await service.stop();
  expect(Object.keys(stored() ?? {})).toHaveLength(1);
});
