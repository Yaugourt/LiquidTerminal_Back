/**
 * The HIP-4 client of Hyperliquid's `/info`: three reads, each one request of weight 20 counted by the meter, one
 * attempt (a 5xx is not retried, which would triple the weight of the call in its minute), the body the type names.
 * `fetch` is a fake; nothing calls Hyperliquid.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { HyperliquidOutcomeClient } from '../../../src/clients/hyperliquid/outcome/outcome.client';
import { HIP4_READ_TIMEOUT_MS } from '../../../src/constants/hip4';
import { hyperliquidWeightMeter } from '../../../src/utils/hyperliquid-weight-meter';

describe('HyperliquidOutcomeClient', () => {
  const realFetch = global.fetch;
  const client = new HyperliquidOutcomeClient();

  beforeEach(() => hyperliquidWeightMeter.reset());
  afterEach(() => hyperliquidWeightMeter.reset());
  afterAll(() => {
    global.fetch = realFetch;
  });

  const spent = (): { weight: number; calls: number } => {
    hyperliquidWeightMeter.flush();
    return hyperliquidWeightMeter.lastMinute() ?? { weight: 0, calls: 0 };
  };

  it('posts the type to /info once and counts 20 for each of the two reads', async () => {
    const fetchMock = jest.fn(async () => new Response(JSON.stringify({ outcomes: [] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    global.fetch = fetchMock as unknown as typeof fetch;
    await client.outcomeMeta();
    await client.outcomeTemplates();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [[firstUrl, firstInit], [, secondInit]] = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(firstUrl).toMatch(/\/info$/);
    expect(firstInit.method).toBe('POST');
    expect(JSON.parse(firstInit.body as string)).toEqual({ type: 'outcomeMeta' });
    expect(JSON.parse(secondInit.body as string)).toEqual({ type: 'outcomeTemplates' });
    expect(spent()).toMatchObject({ weight: 40, calls: 2 });
  });

  it('asks what one outcome was settled to, for 20, and gives back the null of one that is not settled', async () => {
    const fetchMock = jest.fn(async () => new Response('null', { status: 200, headers: { 'content-type': 'application/json' } }));
    global.fetch = fetchMock as unknown as typeof fetch;
    await expect(client.settledOutcome(61484)).resolves.toBeNull();
    const [[, init]] = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(JSON.parse(init.body as string)).toEqual({ type: 'settledOutcome', outcome: 61484 });
    expect(spent()).toMatchObject({ weight: 20, calls: 1 });
  });

  it('makes one attempt on a 503, counts it once, and throws', async () => {
    const fetchMock = jest.fn(async () => new Response('busy', { status: 503 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    await expect(client.outcomeMeta()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(spent()).toMatchObject({ weight: 20, calls: 1 });
  });

  it('waits at most five seconds for an answer', () => {
    expect(HIP4_READ_TIMEOUT_MS).toBe(5_000);
  });
});
