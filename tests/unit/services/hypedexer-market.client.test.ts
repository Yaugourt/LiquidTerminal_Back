/**
 * HypeDexer market-history client: the slippage read puts the coin and the hour in the path, takes the provider's
 * real envelope apart, and refuses a coin that could change the path.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { HypeDexerMarketClient } from '../../../src/clients/hypedexer/rest/market/market.client';
import slippage from '../../fixtures/perps/slippage-2026-12-06.json';

const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

describe('HypeDexerMarketClient.getHourlySlippage', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;
  const client = HypeDexerMarketClient.getInstance();

  beforeEach(() => {
    fetchMock = jest.fn(async () => reply(slippage.xyzTwoHours));
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  it('asks for the hourly buckets of one coin from a whole hour, in UTC, and gives back the list the provider wraps', async () => {
    const rows = (await client.getHourlySlippage('xyz:XYZ100', Date.UTC(2026, 11, 6, 9))) as Array<{ time: string }>;
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toMatch(/\/market\/slippage\/xyz:XYZ100\?start_time=2026-12-06T09:00:00Z&interval=1h$/);
    expect(rows.map((r) => r.time)).toEqual(['2026-12-06T08:00:00', '2026-12-06T09:00:00']);
  });

  it('gives an empty list for a coin it has no book for', async () => {
    fetchMock.mockImplementation(async () => reply(slippage.unknownCoin));
    expect(await client.getHourlySlippage('NOPECOIN', Date.UTC(2026, 11, 6, 9))).toEqual([]);
  });

  it('refuses a coin that is not a market name, before any call', () => {
    for (const coin of ['', '../info', 'BTC?x=1', 'BTC/USDC', 'a b', 'x'.repeat(41)]) {
      expect(() => client.getHourlySlippage(coin, 0)).toThrow('Invalid coin');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
