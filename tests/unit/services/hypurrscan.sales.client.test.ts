/** The list of past sales as the poller keeps it: written when it changes, its read time at every read. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockStore = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string) => void mockStore.set(key, value),
    setIfChanged: async (key: string, value: string) => void mockStore.set(key, value),
    publish: async () => undefined,
  },
}));

import { SPOT_SALES_AT_KEY, SPOT_SALES_KEY } from '../../../src/constants/spot';
import { HypurrscanClient } from '../../../src/clients/hypurrscan/auction.client';

describe('HypurrscanClient, the past sales', () => {
  const realFetch = global.fetch;
  const sales = [{ time: 1, deployer: '0xab', name: 'ABC', deployGas: '-500.0' }];

  afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
  });

  it('keeps the list and the time it was read', async () => {
    global.fetch = jest.fn(async () => new Response(JSON.stringify(sales), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    expect(await HypurrscanClient.getInstance().getPastAuctions()).toEqual(sales);
    expect(JSON.parse(mockStore.get(SPOT_SALES_KEY)!)).toEqual(sales);
    expect(mockStore.get(SPOT_SALES_AT_KEY)).toBe('1800000000000');
  });
});
