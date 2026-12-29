/**
 * The bounds of `GET /hip3/share`: one window and one copy whatever is asked, one read at a time under a time limit,
 * the last copy when the read fails, no read when the history is off. The table and Redis are fakes; rows SYNTHETIC.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {} }));

import { HIP3_SHARE_KEEP_S, HIP3_SHARE_TIMEOUT_MS, HIP3_SHARE_TTL_S, hip3ShareKey } from '../../../src/constants/hip3';
import { hip3ShareSchema } from '../../../src/contracts/hip3/share';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { shareWindow } from '../../../src/services/hip3/hip3.share';
import { Hip3ShareService, type Hip3ShareDeps, type Hip3ShareOutcome } from '../../../src/services/hip3/hip3.share.service';
import { NOW, categoriesView, shareRows } from '../../fixtures/hip3/share-inputs';

function harness() {
  const clock = { now: NOW };
  const enabled = { value: true };
  const categories = { value: categoriesView() as ReturnType<typeof categoriesView> | null };
  const store = new Map<string, string>();
  const repository = { readDayEnds: jest.fn(async () => shareRows(20)) };
  const cache = {
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string, _ttl?: number) => void store.set(key, value)),
  };
  const deps: Hip3ShareDeps = { repository, categories: async () => categories.value, cache: cache as unknown as Hip3ShareDeps['cache'], enabled: () => enabled.value, now: () => clock.now };
  return { service: new Hip3ShareService(deps), clock, enabled, categories, store, repository, cache };
}

const bodyOf = (outcome: Hip3ShareOutcome) => {
  if (outcome.kind !== 'ok') throw new Error(`expected an answer, got ${outcome.kind}`);
  return hip3ShareSchema.parse(JSON.parse(outcome.answer.json).data);
};

describe('the share copy', () => {
  it('is one read of one window under a time limit, kept shared, and read again only after its TTL', async () => {
    const h = harness();
    await h.service.get();
    await h.service.get();
    expect(h.repository.readDayEnds).toHaveBeenCalledTimes(1);
    const { readFromDay, toDay } = shareWindow(NOW);
    expect(h.repository.readDayEnds).toHaveBeenCalledWith(readFromDay, toDay, { timeoutMs: HIP3_SHARE_TIMEOUT_MS });
    expect((toDay - readFromDay) / 86_400_000).toBe(103);
    expect(h.cache.set.mock.calls.map(([key, , ttl]) => [key, ttl])).toEqual([[hip3ShareKey(true), HIP3_SHARE_KEEP_S]]);

    h.clock.now += HIP3_SHARE_TTL_S * 1000;
    expect(bodyOf(await h.service.get()).updatedAt).toBe(h.clock.now);
    expect(h.repository.readDayEnds).toHaveBeenCalledTimes(2);
  });

  it('is read once for requests that come together', async () => {
    const h = harness();
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => h.service.get()));
    expect(outcomes.every((outcome) => outcome.kind === 'ok')).toBe(true);
    expect(h.repository.readDayEnds).toHaveBeenCalledTimes(1);
  });

  it('serves the last copy when the read fails, marked stale once old, and refuses when there is none', async () => {
    const h = harness();
    await h.service.get();
    h.repository.readDayEnds.mockRejectedValue(new Error('statement timeout'));
    h.clock.now += 3 * HIP3_SHARE_TTL_S * 1000;
    expect(bodyOf(await h.service.get()).share).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.HISTORY_STALE] });
    h.store.clear();
    expect(await h.service.get()).toEqual({ kind: 'unavailable' });
  });

  it('reads nothing when the history is switched off', async () => {
    const h = harness();
    h.enabled.value = false;
    expect(await h.service.get()).toEqual({ kind: 'disabled' });
    expect(h.repository.readDayEnds).not.toHaveBeenCalled();
    expect(h.cache.get).not.toHaveBeenCalled();
  });

  it('keeps a copy made without categories apart, so they appear as soon as the list is read', async () => {
    const h = harness();
    h.categories.value = null;
    expect(bodyOf(await h.service.get()).mix.status).toBe('unavailable');
    h.categories.value = categoriesView();
    expect(bodyOf(await h.service.get()).mix.status).toBe('ok');
    expect([...h.store.keys()]).toEqual([hip3ShareKey(false), hip3ShareKey(true)]);
  });
});
