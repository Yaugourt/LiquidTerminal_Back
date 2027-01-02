/**
 * The two HIP-4 reads that used to go to Hyperliquid on their own (the outcome ids and the template registry) now
 * take the copy the markets loop keeps first, so the process makes one `outcomeMeta` read a minute and one
 * `outcomeTemplates` read an hour in all. They still read Hyperliquid themselves when there is no fresh, complete
 * copy, or when the section's switches are off: nothing changes for them then.
 */
jest.mock('../../../src/core/redis.service', () => ({
  redisService: { get: jest.fn(async () => null), set: jest.fn(), isHealthy: () => true },
}));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { Hip4MarketsReader } from '../../../src/services/hip4/hip4.markets.reader';
import { IndexerHip4Service } from '../../../src/services/indexer/indexer-hip4.service';
import { hyperliquidWeightMeter } from '../../../src/utils/hyperliquid-weight-meter';

type Internals = {
  readHlOutcomeIds(): Promise<number[]>;
  fetchHlOutcomeTemplates(): Promise<unknown[]>;
};

describe('the HIP-4 reads that take the markets copy first', () => {
  const realFetch = global.fetch;
  const service = IndexerHip4Service.getInstance() as unknown as Internals;
  const answer = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const copy = { freshOutcomeIds: jest.fn(), freshTemplateRows: jest.fn() };

  beforeEach(() => {
    hyperliquidWeightMeter.reset();
    copy.freshOutcomeIds.mockReset();
    copy.freshTemplateRows.mockReset();
    jest.spyOn(Hip4MarketsReader, 'getInstance').mockReturnValue(copy as unknown as Hip4MarketsReader);
    delete process.env.HIP4_ENABLED;
    delete process.env.HIP4_MARKETS_ENABLED;
  });
  afterEach(() => {
    jest.restoreAllMocks();
    hyperliquidWeightMeter.reset();
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  const spent = (): { weight: number; calls: number } => {
    hyperliquidWeightMeter.flush();
    return hyperliquidWeightMeter.lastMinute() ?? { weight: 0, calls: 0 };
  };

  it('answers the outcome ids from the copy with no call and no weight', async () => {
    copy.freshOutcomeIds.mockResolvedValue([5, 6, 7]);
    global.fetch = jest.fn(async () => answer({})) as unknown as typeof fetch;
    await expect(service.readHlOutcomeIds()).resolves.toEqual([5, 6, 7]);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(spent()).toMatchObject({ weight: 0, calls: 0 });
  });

  it('answers the registry from the copy with no call and no weight', async () => {
    copy.freshTemplateRows.mockResolvedValue([{ id: 'binaryPrice', name: '{perp} above {threshold}?' }]);
    global.fetch = jest.fn(async () => answer([])) as unknown as typeof fetch;
    await expect(service.fetchHlOutcomeTemplates()).resolves.toEqual([{ id: 'binaryPrice', name: '{perp} above {threshold}?' }]);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(spent()).toMatchObject({ weight: 0, calls: 0 });
  });

  it.each([
    ['there is no fresh complete copy', () => copy.freshOutcomeIds.mockResolvedValue(null)],
    ['the copy holds no outcome', () => copy.freshOutcomeIds.mockResolvedValue([])],
    ['reading the copy fails', () => copy.freshOutcomeIds.mockRejectedValue(new Error('redis'))],
  ])('reads Hyperliquid itself, as before, when %s', async (_label, arrange) => {
    arrange();
    global.fetch = jest.fn(async () => answer({ outcomes: [{ outcome: 1 }, { outcome: 2 }] })) as unknown as typeof fetch;
    await expect(service.readHlOutcomeIds()).resolves.toEqual([1, 2]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(spent()).toMatchObject({ weight: 20, calls: 1 });
  });

  it('reads the registry itself when the copy has none fresh', async () => {
    copy.freshTemplateRows.mockResolvedValue(null);
    global.fetch = jest.fn(async () => answer([{ id: 'a', name: 'A?' }])) as unknown as typeof fetch;
    await expect(service.fetchHlOutcomeTemplates()).resolves.toEqual([{ id: 'a', name: 'A?' }]);
    expect(spent()).toMatchObject({ weight: 20, calls: 1 });
  });

  it.each(['HIP4_ENABLED', 'HIP4_MARKETS_ENABLED'])('does not look at the copy at all with %s=false', async (name) => {
    process.env[name] = 'false';
    global.fetch = jest.fn(async () => answer({ outcomes: [{ outcome: 9 }] })) as unknown as typeof fetch;
    await expect(service.readHlOutcomeIds()).resolves.toEqual([9]);
    expect(copy.freshOutcomeIds).not.toHaveBeenCalled();
    global.fetch = jest.fn(async () => answer([{ id: 'x', name: 'X?' }])) as unknown as typeof fetch;
    await service.fetchHlOutcomeTemplates();
    expect(copy.freshTemplateRows).not.toHaveBeenCalled();
  });
});
