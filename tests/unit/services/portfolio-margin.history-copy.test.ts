/**
 * The look at the reserve history (`peekHistoryRead`) must find what the read of it (`getHistoryRead`) keeps: the read
 * writes through the real cache service, then the look reads back. A key or a shape changed on one side only fails here.
 */
const store = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    isHealthy: () => true,
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => void store.set(key, value),
    delete: async (key: string) => void store.delete(key),
    scan: async () => [],
    getClient: () => ({ set: async () => 'OK', exists: async () => 0, expire: async () => 1 }),
  },
}));
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { PortfolioMarginService } from '../../../src/services/portfolio-margin/portfolio-margin.service';

const USDC = 0;
const sample = { time: Date.UTC(2026, 11, 28, 4), utilization: '0.8', oraclePx: '1.0', totalSupplied: '100', totalBorrowed: '80', borrowYearlyRate: '0.05', supplyYearlyRate: '0.04' };
const service = PortfolioMarginService.getInstance();
const realFetch = global.fetch;
const fetchMock = jest.fn(async () => new Response(JSON.stringify({ token: USDC, history: [sample] }), { status: 200 }));

beforeEach(() => {
  store.clear();
  fetchMock.mockClear();
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterAll(() => {
  global.fetch = realFetch;
});

/** The entries of the cache itself, without the last copies: what is left out when an entry has expired. */
const expireEntries = () => {
  for (const key of [...store.keys()]) if (!key.endsWith(':last')) store.delete(key);
};

describe('peekHistoryRead', () => {
  it('finds what getHistoryRead keeps, the same rows and the same time, without a read', async () => {
    const read = await service.getHistoryRead(USDC);
    expect(read.rows).toEqual([sample]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(await service.peekHistoryRead(USDC)).toEqual(read);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('finds the last copy once the entry has expired, still without a read', async () => {
    const read = await service.getHistoryRead(USDC);
    expireEntries();
    expect(store.size).toBeGreaterThan(0);

    expect(await service.peekHistoryRead(USDC)).toEqual(read);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('the route of the old page says when its samples were read, the last copy included', async () => {
    const before = Date.now();
    const first = await service.getHistory(USDC, '4h');
    expect(first.history).toEqual([sample]);
    expect(first.readAt).toBeGreaterThanOrEqual(before);
    expireEntries();
    fetchMock.mockImplementationOnce(async () => new Response('down', { status: 503 }));
    expect(await service.getHistory(USDC, '4h')).toEqual(first);
  });

  it('is null with nothing kept, for this reserve or at this interval, and asks for nothing', async () => {
    expect(await service.peekHistoryRead(USDC)).toBeNull();
    await service.getHistory(USDC, '1d');
    await service.getHistoryRead(USDC + 1);
    fetchMock.mockClear();

    expect(await service.peekHistoryRead(USDC)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
