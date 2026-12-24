/**
 * The registrations loop and the reader of its copy: what a pass reads and keeps, what a failure keeps, that the
 * switch really stops everything, that two looks never overlap, and what the reader serves when Redis is down.
 * The feed and Redis are fakes; nothing here calls an upstream.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import {
  HIP3_REGISTRATIONS_EVERY_MS,
  HIP3_REGISTRATIONS_KEY,
  HIP3_REGISTRATIONS_LOCK,
  HIP3_REGISTRATIONS_READ_MEMO_MS,
  HIP3_REGISTRATIONS_REDIS_TTL_S,
  HIP3_REGISTRATIONS_STALE_AFTER_MS,
} from '../../../src/constants/hip3';
import { registrationsCopySchema, type RegistrationsCopy } from '../../../src/contracts/hip3/registrations';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { registrationsHealth } from '../../../src/services/hip3/hip3.registrations';
import { Hip3RegistrationsReader } from '../../../src/services/hip3/hip3.registrations.reader';
import { Hip3RegistrationsService, registrationsReader, type RegistrationsFeedRead } from '../../../src/services/hip3/hip3.registrations.service';
import type { ReferenceLoopDeps } from '../../../src/services/perps/perps.reference.service';
import { REFERENCE_FAILED_RETRY_MS } from '../../../src/services/perps/perps.reference.service';
import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { RECORDED_FEED, RECORDED_FEED_AT, recordedCopy } from '../../fixtures/hip3/registrations-inputs';

const T0 = RECORDED_FEED_AT + 3_600_000;

/** A loop with a fake feed, a fake Redis, a fake lock and a clock the test moves. */
function harness(feed: () => Promise<RegistrationsFeedRead>, seed?: RegistrationsCopy) {
  const clock = { now: T0 };
  const store = new Map<string, string>();
  if (seed) store.set(HIP3_REGISTRATIONS_KEY, JSON.stringify(seed));
  const sets: Array<{ key: string; ttl: number }> = [];
  const locks: string[] = [];
  const deps: ReferenceLoopDeps = {
    store: {
      get: jest.fn(async (key) => store.get(key) ?? null),
      set: jest.fn(async (key, value, ttl) => {
        store.set(key, value);
        sets.push({ key, ttl });
      }),
    },
    lock: async (key, _ttl, run, options) => {
      locks.push(`${key}:${options.renew}`);
      await run();
      return true;
    },
    now: () => clock.now,
  };
  const service = new Hip3RegistrationsService(registrationsReader(feed), deps);
  return { service, clock, store, sets, locks, deps };
}

const fresh = (data: unknown = RECORDED_FEED): RegistrationsFeedRead => ({ data, stale: false });

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.HIP3_ENABLED;
});

describe('the registrations loop', () => {
  it('reads the feed once on a cold start, under a renewed lock, and keeps the digest in Redis for a day', async () => {
    const feed = jest.fn(async () => fresh());
    const h = harness(feed);
    await h.service.tick();
    expect(feed).toHaveBeenCalledTimes(1);
    expect(h.locks).toEqual([`${HIP3_REGISTRATIONS_LOCK}:true`]);
    expect(h.sets).toEqual([{ key: HIP3_REGISTRATIONS_KEY, ttl: HIP3_REGISTRATIONS_REDIS_TTL_S }]);
    expect(HIP3_REGISTRATIONS_REDIS_TTL_S).toBe(86_400);
    const stored = registrationsCopySchema.parse(JSON.parse(h.store.get(HIP3_REGISTRATIONS_KEY) as string));
    expect(stored.readAt).toBe(T0);
    expect(stored.rows).toHaveLength(297);
    expect(stored.rows.filter((row) => row.status === 'failed')).toHaveLength(43);
  });

  it('does nothing, with no lock and no read, while the digest is younger than 5 minutes, and reads again after', async () => {
    const feed = jest.fn(async () => fresh());
    const h = harness(feed);
    await h.service.tick();
    h.clock.now += HIP3_REGISTRATIONS_EVERY_MS - 1;
    await h.service.tick();
    expect(feed).toHaveBeenCalledTimes(1);
    expect(h.locks).toHaveLength(1);
    h.clock.now += 1;
    await h.service.tick();
    expect(feed).toHaveBeenCalledTimes(2);
  });

  it('takes the digest another instance wrote and reads nothing', async () => {
    const feed = jest.fn(async () => fresh());
    const h = harness(feed, recordedCopy(T0 - 60_000));
    await h.service.tick();
    expect(feed).not.toHaveBeenCalled();
    expect(h.locks).toEqual([]);
  });

  it('keeps the last digest when the feed fails, tries again after two minutes, warns once, and says when it works again', async () => {
    let failure: Error | null = new Error('feed unavailable');
    const feed = jest.fn(async () => {
      if (failure) throw failure;
      return fresh();
    });
    const seed = recordedCopy(T0 - HIP3_REGISTRATIONS_EVERY_MS - 1);
    const h = harness(feed, seed);
    await h.service.tick();
    expect(h.sets).toEqual([]);
    expect(JSON.parse(h.store.get(HIP3_REGISTRATIONS_KEY) as string).readAt).toBe(seed.readAt);
    h.clock.now += 60_000;
    await h.service.tick();
    expect(feed).toHaveBeenCalledTimes(1);
    h.clock.now += REFERENCE_FAILED_RETRY_MS;
    await h.service.tick();
    expect(feed).toHaveBeenCalledTimes(2);
    expect(logDeduplicator.warn).toHaveBeenCalledTimes(1);
    failure = null;
    h.clock.now += REFERENCE_FAILED_RETRY_MS;
    await h.service.tick();
    expect(h.sets).toHaveLength(1);
    expect(logDeduplicator.info).toHaveBeenCalledWith('Perps reference: read again, the copy is renewed', { read: 'hip3 registrations' });
  });

  it('serves the kept digest as stale once it is 15 minutes old, whatever the feed does', async () => {
    const feed = jest.fn(async () => {
      throw new Error('down');
    });
    const seed = recordedCopy(T0 - HIP3_REGISTRATIONS_EVERY_MS - 1);
    const h = harness(feed, seed);
    await h.service.tick();
    const stored = registrationsCopySchema.parse(JSON.parse(h.store.get(HIP3_REGISTRATIONS_KEY) as string));
    const reader = new Hip3RegistrationsReader(async (key) => h.store.get(key) ?? null, () => h.clock.now);
    const view = await reader.get();
    expect(view?.readAt).toBe(stored.readAt);
    expect(registrationsHealth(view!, stored.readAt + HIP3_REGISTRATIONS_STALE_AFTER_MS, false).status).toBe('ok');
    expect(registrationsHealth(view!, stored.readAt + HIP3_REGISTRATIONS_STALE_AFTER_MS + 1, false)).toEqual({ status: 'stale', reasons: [HIP3_REASON.REGISTRATIONS_STALE] });
  });

  it('treats a feed served from an old copy as a failed read: the digest keeps its own read time', async () => {
    const feed = jest.fn(async () => ({ data: RECORDED_FEED, stale: true }));
    const seed = recordedCopy(T0 - HIP3_REGISTRATIONS_EVERY_MS - 1);
    const h = harness(feed, seed);
    await h.service.tick();
    expect(feed).toHaveBeenCalledTimes(1);
    expect(h.sets).toEqual([]);
    expect(JSON.parse(h.store.get(HIP3_REGISTRATIONS_KEY) as string).readAt).toBe(seed.readAt);
  });

  it('never stores a feed of another shape, and an empty feed does not replace a good digest', async () => {
    for (const bad of [[], { data: RECORDED_FEED }, 'oops', [{ time: 1 }]]) {
      const h = harness(jest.fn(async () => fresh(bad)), recordedCopy(T0 - HIP3_REGISTRATIONS_EVERY_MS - 1));
      await h.service.tick();
      expect(h.sets).toEqual([]);
    }
  });

  it('warns about rows it cannot read and still keeps the others', async () => {
    const h = harness(jest.fn(async () => fresh([...RECORDED_FEED, { time: 7 }])));
    await h.service.tick();
    expect(logDeduplicator.warn).toHaveBeenCalledWith('HIP-3 registrations: rows of the feed are in a shape this version cannot read', { unreadRows: 1, feedRows: 302 });
    expect(JSON.parse(h.store.get(HIP3_REGISTRATIONS_KEY) as string).unreadRows).toBe(1);
  });

  it('never has two passes in flight: a look that comes while one runs reads nothing', async () => {
    let release: () => void = () => undefined;
    const feed = jest.fn(
      () =>
        new Promise<RegistrationsFeedRead>((resolve) => {
          release = () => resolve(fresh());
        })
    );
    const h = harness(feed);
    const first = h.service.tick();
    await new Promise((resolve) => setImmediate(resolve));
    await h.service.tick();
    await h.service.tick();
    expect(feed).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(h.sets).toHaveLength(1);
  });

  describe('the switch', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('HIP3_ENABLED=false starts nothing: no tick, no Redis read, no lock, no feed read, however long it waits', async () => {
      process.env.HIP3_ENABLED = 'false';
      const feed = jest.fn(async () => fresh());
      const h = harness(feed);
      h.service.startPolling();
      await jest.advanceTimersByTimeAsync(30 * 60_000);
      expect(feed).not.toHaveBeenCalled();
      expect(h.deps.store.get).not.toHaveBeenCalled();
      expect(h.deps.store.set).not.toHaveBeenCalled();
      expect(h.locks).toEqual([]);
      expect(logDeduplicator.info).toHaveBeenCalledWith('HIP-3 registrations read disabled (HIP3_ENABLED=false)');
    });

    it('on, it reads at once, then looks every minute and reads only when the digest is due', async () => {
      const feed = jest.fn(async () => fresh());
      const h = harness(feed);
      h.service.startPolling();
      await jest.advanceTimersByTimeAsync(0);
      expect(feed).toHaveBeenCalledTimes(1);
      h.clock.now += HIP3_REGISTRATIONS_EVERY_MS;
      await jest.advanceTimersByTimeAsync(60_000);
      expect(feed).toHaveBeenCalledTimes(2);
      h.service.stopPolling();
      h.clock.now += HIP3_REGISTRATIONS_EVERY_MS;
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(feed).toHaveBeenCalledTimes(2);
    });
  });
});

describe('the feed read of the loop', () => {
  it('builds the digest at the time of the pass', async () => {
    const copy = await registrationsReader(async () => fresh())(null, T0);
    expect(copy.readAt).toBe(T0);
    expect(copy.rows).toHaveLength(297);
  });
});

describe('the reader of the digest', () => {
  const copyJson = JSON.stringify(recordedCopy());

  it('reads Redis at most every 30 seconds, whoever asks, and shares the read of callers that come together', async () => {
    let now = T0;
    const store = jest.fn(async () => copyJson);
    const reader = new Hip3RegistrationsReader(store, () => now);
    await Promise.all([reader.get(), reader.get(), reader.get()]);
    expect(store).toHaveBeenCalledTimes(1);
    now += HIP3_REGISTRATIONS_READ_MEMO_MS - 1;
    await reader.get();
    expect(store).toHaveBeenCalledTimes(1);
    now += 1;
    await reader.get();
    expect(store).toHaveBeenCalledTimes(2);
    expect(store).toHaveBeenCalledWith(HIP3_REGISTRATIONS_KEY);
  });

  it('gives null with no copy, and picks it up within the memo once the loop has written it', async () => {
    let now = T0;
    let raw: string | null = null;
    const reader = new Hip3RegistrationsReader(async () => raw, () => now);
    expect(await reader.get()).toBeNull();
    raw = copyJson;
    expect(await reader.get()).toBeNull();
    now += HIP3_REGISTRATIONS_READ_MEMO_MS;
    expect((await reader.get())?.rows).toHaveLength(297);
  });

  it('keeps serving the view it holds while Redis cannot be read, until the copy would have left Redis, then gives null', async () => {
    let now = RECORDED_FEED_AT + 60_000;
    let failing = false;
    const reader = new Hip3RegistrationsReader(async () => {
      if (failing) throw new Error('redis down');
      return copyJson;
    }, () => now);
    expect((await reader.get())?.readAt).toBe(RECORDED_FEED_AT);
    failing = true;
    now += HIP3_REGISTRATIONS_READ_MEMO_MS;
    expect((await reader.get())?.readAt).toBe(RECORDED_FEED_AT);
    now = RECORDED_FEED_AT + HIP3_REGISTRATIONS_REDIS_TTL_S * 1000 + 1;
    expect(await reader.get()).toBeNull();
  });

  it('ignores a copy that is not what this version writes, with a warning', async () => {
    for (const raw of ['{"readAt":1}', 'not json', '[]']) {
      const reader = new Hip3RegistrationsReader(async () => raw, () => T0);
      expect(await reader.get()).toBeNull();
    }
    expect(logDeduplicator.warn).toHaveBeenCalledTimes(3);
  });
});
