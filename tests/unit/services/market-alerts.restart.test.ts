/** What the market alerts keep across a restart, and which Telegram account they reach. */
const mockRedis = new Map<string, string>();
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
jest.mock('../../../src/clients/hyperliquid/perp/perp.assetcontext.client', () => ({
  HyperliquidPerpClient: { getInstance: () => ({ getMetaAndAssetCtxsRaw: async () => [{ universe: [{ name: 'BTC', maxLeverage: 40 }] }, [mockCtx]] }) },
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
  mockSent.length = 0;
  mockDb.rules = [{ id: 'r1', userId: 1, telegramId: 42n, type: 'funding', name: 'Funding', params: { coin: null, aprPct: 100 } }];
  mockDb.links = [{ telegramId: 42n, linkedUserId: 1 }];
});
afterEach(() => jest.useRealTimers());

it('does not send a standing condition again after a restart, until its cooldown is over', async () => {
  const first = boot();
  await jest.advanceTimersByTimeAsync(60_000);
  expect(mockSent).toHaveLength(1);
  first.stop();

  const second = boot();
  await jest.advanceTimersByTimeAsync(60_000);
  expect(mockSent).toHaveLength(1);

  await jest.advanceTimersByTimeAsync(8 * HOUR);
  expect(mockSent).toHaveLength(2);
  second.stop();
});

it('starts without the stored cooldowns when they cannot be read', async () => {
  mockRedis.set('alerts:market:cooldowns', '{broken');
  const service = boot();
  await jest.advanceTimersByTimeAsync(30_000);
  expect(mockSent).toHaveLength(1);
  service.stop();
});

it('reaches the Telegram linked now, and nobody once it is unlinked', async () => {
  mockDb.links = [{ telegramId: 42n, linkedUserId: null }, { telegramId: 77n, linkedUserId: 1 }];
  const service = boot();
  await jest.advanceTimersByTimeAsync(30_000);
  expect(mockSent).toEqual([{ telegramId: '77', kind: 'funding' }]);
  service.stop();

  mockSent.length = 0;
  mockRedis.clear();
  mockDb.links = [{ telegramId: 42n, linkedUserId: 9 }];
  const unlinked = boot();
  await jest.advanceTimersByTimeAsync(30_000);
  expect(mockSent).toEqual([]);
  unlinked.stop();
});
