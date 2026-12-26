/** The answer of `GET /spot/order-flow` kept by its service: what it reads, when it is rebuilt, and that it calls nobody. */
import { spotOrderFlowSchema } from '../../../src/contracts/spot/order-flow';
import { SpotOrderFlowService, type SpotOrderFlowDeps } from '../../../src/services/spot/order-flow/spot.order-flow.service';
import { feedHarness, spotFill } from '../../fixtures/spot/fills';
import { model, NOW } from '../../fixtures/spot/market';
import { twapView } from '../../fixtures/spot/order-flow';

jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

async function harness(over: Partial<SpotOrderFlowDeps> = {}) {
  const feed = feedHarness();
  await feed.listen();
  const held = { model: model(), view: twapView() };
  const read = jest.fn(async () => held.view);
  const service = new SpotOrderFlowService({
    model: async () => held.model,
    twap: { enabled: () => true, read },
    fills: feed.feed,
    switches: { section: () => true },
    now: () => feed.clock.now,
    ...over,
  });
  const answer = async () => {
    const serialized = await service.get();
    return serialized && { etag: serialized.etag, data: spotOrderFlowSchema.parse(JSON.parse(serialized.json).data) };
  };
  return { feed, held, read, service, answer };
}

describe('SpotOrderFlowService', () => {
  const realFetch = global.fetch;
  const fetchMock = jest.fn();
  beforeAll(() => {
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  it('answers from the three copies and writes nothing', async () => {
    const h = await harness();
    h.feed.client.fills([spotFill('@107', { sz: 1000, time: NOW - 1000 })]);
    const writes = h.feed.store.set.mock.calls.length + h.feed.store.hashSet.mock.calls.length;
    const first = (await h.answer())!;
    expect(first.data.summary.data!.orders).toBe(5);
    expect(first.data.large.data!.classes[0]).toMatchObject({ trades: 1, volumeUsd: 20_000 });
    expect(first.data.latest.data!.pairs[0].trades).toHaveLength(1);
    expect(h.feed.store.set.mock.calls.length + h.feed.store.hashSet.mock.calls.length).toBe(writes);
    expect(fetchMock).not.toHaveBeenCalled();
    h.feed.feed.stop();
  });

  it('looks at the copies every five seconds and rebuilds when one changed, or once a minute', async () => {
    const h = await harness();
    const first = (await h.answer())!;
    h.feed.clock.now += 1_000;
    await h.answer();
    expect(h.read).toHaveBeenCalledTimes(1);

    h.feed.clock.now += 5_000;
    expect((await h.answer())!.etag).toBe(first.etag);
    expect(h.read).toHaveBeenCalledTimes(2);

    h.feed.client.fills([spotFill('@107', { sz: 1000 })]);
    h.feed.clock.now += 5_000;
    const traded = (await h.answer())!;
    expect(traded.data.large.data!.classes[0].trades).toBe(1);

    h.feed.clock.now += 60_000;
    expect((await h.answer())!.data.asOf).toBe(h.feed.clock.now);

    h.held.view = twapView({ rows: [] });
    h.feed.clock.now += 5_000;
    expect((await h.answer())!.data.summary.data!.orders).toBe(0);
    h.feed.feed.stop();
  });

  it('says the live fills are off, and what a failing read leaves', async () => {
    const h = await harness({ twap: { enabled: () => true, read: async () => Promise.reject(new Error('down')) } });
    const listening = (await h.answer())!.data;
    expect(listening.summary).toMatchObject({ data: null, status: 'unavailable' });
    expect(listening.summary.reasons).toContain('SPOT_TWAP_NO_COPY');
    h.feed.feed.stop();
    h.feed.clock.now += 5_000;
    // Nothing at all to show: no answer, and the one kept is not served in its place.
    expect(await h.service.get()).toBeNull();
  });

  it('is nothing while the section is switched off, and reads nothing', async () => {
    const h = await harness({ switches: { section: () => false } });
    expect(await h.service.get()).toBeNull();
    expect(h.read).not.toHaveBeenCalled();
    h.feed.feed.stop();
  });
});
