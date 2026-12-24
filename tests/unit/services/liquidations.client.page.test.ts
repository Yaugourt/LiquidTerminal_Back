/**
 * `getLiquidationsPage` keeps the paging of the provider's list (`next_cursor`, `has_more`): the
 * bounded re-read continues from the cursor. The answers are the provider's real envelope shape
 * (read 2026-12-08), served by a fake fetch.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({
  redisService: { get: jest.fn(async () => null), set: jest.fn(async () => undefined) },
}));

import { readFileSync } from 'fs';
import { join } from 'path';
import { HLIndexerLiquidationsClient } from '../../../src/clients/hypedexer/rest/liquidations/liquidations.client';
import type { Liquidation } from '../../../src/types/liquidations.types';

const { pages } = JSON.parse(
  readFileSync(join(__dirname, '../../fixtures/liquidations/provider-pages-trimmed.json'), 'utf8')
) as { pages: Liquidation[][] };

const json = (body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });

const envelope = (data: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  success: true,
  message: 'Fetched liquidation events',
  data,
  total_count: 34318,
  execution_time_ms: 141.37,
  next_cursor: '1796697230325:305754733584208',
  has_more: true,
  ...extra,
});

describe('HLIndexerLiquidationsClient.getLiquidationsPage', () => {
  const realFetch = global.fetch;
  const client = HLIndexerLiquidationsClient.getInstance();
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('returns the rows with the cursor and has_more, and asks with the window, the order and the cursor', async () => {
    fetchMock.mockResolvedValueOnce(json(envelope(pages[0]), { 'x-credit-cost': '12' }));

    const response = await client.getLiquidationsPage({
      start_time: '2026-12-08T00:00:00.000Z',
      end_time: '2026-12-08T03:00:00.000Z',
      limit: 1000,
      order: 'DESC',
      cursor: '1796700482855:662067934405443',
    });

    expect(response.data).toHaveLength(pages[0].length);
    expect(response.has_more).toBe(true);
    expect(response.next_cursor).toBe('1796697230325:305754733584208');
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.pathname).toBe('/liquidations/');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      start_time: '2026-12-08T00:00:00.000Z',
      end_time: '2026-12-08T03:00:00.000Z',
      limit: '1000',
      order: 'DESC',
      cursor: '1796700482855:662067934405443',
    });
  });

  it('keeps has_more false and a null cursor on the last page', async () => {
    fetchMock.mockResolvedValueOnce(json(envelope(pages[1], { has_more: false, next_cursor: null })));
    const response = await client.getLiquidationsPage({ limit: 1000 });
    expect(response).toMatchObject({ has_more: false, next_cursor: null });
  });

  it('repairs a doubled time_ms like every other read of the client', async () => {
    const [first] = pages[0];
    fetchMock.mockResolvedValueOnce(json(envelope([{ ...first, time_ms: first.time_ms * 2 }])));
    const response = await client.getLiquidationsPage({ limit: 1000 });
    expect(response.data[0].time_ms).toBe(first.time_ms);
  });

  it('refuses an answer that does not say whether there are more rows', async () => {
    fetchMock.mockResolvedValueOnce(json({ success: true, data: pages[0], next_cursor: 'a:b' }));
    await expect(client.getLiquidationsPage({ limit: 1000 })).rejects.toThrow('does not say whether there are more rows');
  });

  it('refuses a bare list, which has no paging at all', async () => {
    fetchMock.mockResolvedValueOnce(json(pages[0]));
    await expect(client.getLiquidationsPage({ limit: 1000 })).rejects.toThrow('does not say whether there are more rows');
  });
});
