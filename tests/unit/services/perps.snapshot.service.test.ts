/**
 * The snapshot every Perpetuals route is built from: picks the two copies,
 * builds the rows once, keeps them 2 s, says how old and how complete they are.
 * Both copies are fakes: the service has no other way to get data.
 */
import { PerpsSnapshotService, PERPS_SNAPSHOT_KEEP_MS, PERPS_SNAPSHOT_MEMO_MS, type PerpsSnapshotSources } from '../../../src/services/perps/perps.snapshot.service';
import { HIP3_STALE_AFTER_MS, NATIVE_STALE_AFTER_MS, inputsHealth } from '../../../src/services/perps/perps.health';
import { PERPS_REASON } from '../../../src/contracts/perps/status';
import type { PerpContextsCopy } from '../../../src/clients/hyperliquid/perp/perp.copy';
import { FULL_HIP3, FULL_NATIVE } from '../../fixtures/perps/mockup-inputs';

jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// The service imports the universe service, which imports the clients and Redis: none is used here.
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/services/hip3/hip3-universe.service', () => ({
  Hip3UniverseService: { getInstance: () => ({ getUniverse: () => { throw new Error('the default source must not be used'); } }) },
  HIP3_LIVE_MAX_AGE_MS: 100_000,
}));

const T0 = 1_795_000_000_000;

interface Harness {
  service: PerpsSnapshotService;
  clock: { now: number };
  native: { copy: PerpContextsCopy | null | Error };
  hip3: { copy: (typeof FULL_HIP3 & { readAt: number | null; liveAt: number | null }) | null | Error };
  reads: { native: number; hip3: number };
}

function harness(): Harness {
  const clock = { now: T0 };
  const native: Harness['native'] = { copy: { contexts: FULL_NATIVE, at: T0 - 1_500 } };
  const hip3: Harness['hip3'] = { copy: { ...FULL_HIP3, readAt: T0 - 40_000, liveAt: T0 - 12_000 } };
  const reads = { native: 0, hip3: 0 };
  const sources: PerpsSnapshotSources = {
    readNative: async () => {
      reads.native++;
      if (native.copy instanceof Error) throw native.copy;
      return native.copy;
    },
    readHip3: async () => {
      reads.hip3++;
      if (hip3.copy instanceof Error) throw hip3.copy;
      return hip3.copy;
    },
    now: () => clock.now,
  };
  return { service: new PerpsSnapshotService(sources), clock, native, hip3, reads };
}

describe('the snapshot', () => {
  it('builds the 354 rows of the full reading, ok, with the oldest input as its read time', async () => {
    const { service } = harness();
    const snapshot = await service.get();
    expect(snapshot).not.toBeNull();
    expect(snapshot?.perps.rows).toHaveLength(354);
    expect(snapshot?.status).toBe('ok');
    expect(snapshot?.reasons).toEqual([]);
    // Native written 1.5 s ago, the HIP-3 frame 12 s ago: the read time is the older, never the build time.
    expect(snapshot?.readAt).toBe(T0 - 12_000);
    expect(snapshot?.updatedAt).toBe(T0);
    expect(snapshot?.inputs).toEqual({ nativeAt: T0 - 1_500, hip3At: T0 - 12_000 });
  });

  it('reads the provider tour time when the HIP-3 copy has no live frame', async () => {
    const h = harness();
    h.hip3.copy = { ...FULL_HIP3, readAt: T0 - 40_000, liveAt: null };
    expect((await h.service.get())?.readAt).toBe(T0 - 40_000);
  });

  it('is partial, with native rows only and no share, when the HIP-3 universe has no copy', async () => {
    const h = harness();
    h.hip3.copy = null;
    const snapshot = await h.service.get();
    expect(snapshot?.status).toBe('partial');
    expect(snapshot?.reasons).toEqual([PERPS_REASON.HIP3_NO_COPY]);
    expect(snapshot?.perps.rows).toHaveLength(179);
    expect(snapshot?.perps.shares.volume).toEqual({ native: null, hip3: null });
    expect(snapshot?.readAt).toBe(T0 - 1_500);
    expect(snapshot?.inputs.hip3At).toBeNull();
  });

  it('is partial, with HIP-3 rows only, when the native contexts have no copy', async () => {
    const h = harness();
    h.native.copy = null;
    const snapshot = await h.service.get();
    expect(snapshot?.status).toBe('partial');
    expect(snapshot?.reasons).toEqual([PERPS_REASON.NATIVE_NO_COPY]);
    expect(snapshot?.perps.rows).toHaveLength(175);
    expect(snapshot?.readAt).toBe(T0 - 12_000);
  });

  it('counts a universe with no market, or an input that throws, as no copy', async () => {
    const h = harness();
    h.hip3.copy = { markets: [], dexes: [], readAt: null, liveAt: null };
    expect((await h.service.get())?.reasons).toEqual([PERPS_REASON.HIP3_NO_COPY]);
    h.clock.now += PERPS_SNAPSHOT_MEMO_MS;
    h.hip3.copy = new Error('redis went away');
    h.native.copy = new Error('so did this');
    // Both unreadable, but the previous snapshot is still held.
    expect((await h.service.get())?.status).toBe('partial');
  });

  it('is null at a cold start: no copy at all', async () => {
    const h = harness();
    h.native.copy = null;
    h.hip3.copy = null;
    expect(await h.service.get()).toBeNull();
  });

  it('is null when the native contexts do not line up with their universe and there is no HIP-3', async () => {
    const h = harness();
    h.native.copy = { contexts: [FULL_NATIVE[0], FULL_NATIVE[1].slice(1)], at: T0 };
    h.hip3.copy = null;
    expect(await h.service.get()).toBeNull();
  });

  it('is stale, with the reason, when an input is older than three times its cadence', async () => {
    const h = harness();
    h.native.copy = { contexts: FULL_NATIVE, at: T0 - NATIVE_STALE_AFTER_MS - 1 };
    const stale = await h.service.get();
    expect(stale?.status).toBe('stale');
    expect(stale?.reasons).toEqual([PERPS_REASON.NATIVE_STALE]);
    expect(stale?.readAt).toBe(T0 - NATIVE_STALE_AFTER_MS - 1);

    const h2 = harness();
    h2.hip3.copy = { ...FULL_HIP3, readAt: T0, liveAt: T0 - HIP3_STALE_AFTER_MS - 1 };
    expect((await h2.service.get())?.reasons).toEqual([PERPS_REASON.HIP3_STALE]);
  });

  it('has no read time when a copy carries none, and does not call that stale', async () => {
    const h = harness();
    h.native.copy = { contexts: FULL_NATIVE, at: null };
    const snapshot = await h.service.get();
    expect(snapshot?.readAt).toBeNull();
    expect(snapshot?.status).toBe('ok');
  });
});

describe('the memo', () => {
  it('builds once for the requests of one 2 s window, which share one build', async () => {
    const h = harness();
    const [a, b, c] = await Promise.all([h.service.get(), h.service.get(), h.service.get()]);
    expect(h.reads).toEqual({ native: 1, hip3: 1 });
    expect(b).toBe(a);
    expect(c).toBe(a);
    h.clock.now += PERPS_SNAPSHOT_MEMO_MS - 1;
    expect(await h.service.get()).toBe(a);
    expect(h.reads.native).toBe(1);
  });

  it('builds again after the window, with a larger seq', async () => {
    const h = harness();
    const first = await h.service.get();
    h.clock.now += PERPS_SNAPSHOT_MEMO_MS;
    const second = await h.service.get();
    expect(second).not.toBe(first);
    expect((second?.seq ?? 0) > (first?.seq ?? 0)).toBe(true);
    expect(second?.updatedAt).toBe(T0 + PERPS_SNAPSHOT_MEMO_MS);
  });

  it('never gives two snapshots the same seq, even built in the same millisecond or after the clock went back', async () => {
    const h = harness();
    const seqs: number[] = [];
    for (let i = 0; i < 4; i++) {
      seqs.push((await h.service.get())?.seq as number);
      h.clock.now += i === 2 ? -10_000 : PERPS_SNAPSHOT_MEMO_MS;
    }
    expect(seqs.every((seq, i) => i === 0 || seq > seqs[i - 1])).toBe(true);
  });

  it('keeps serving the last snapshot, as it ages, when the copies disappear, then lets it go', async () => {
    const h = harness();
    const good = await h.service.get();
    h.native.copy = null;
    h.hip3.copy = null;

    h.clock.now += 5 * 60_000;
    const aged = await h.service.get();
    expect(aged?.seq).toBe(good?.seq);
    expect([good?.rev, aged?.rev]).toEqual([0, 1]);
    expect(aged?.updatedAt).toBe(good?.updatedAt);
    expect(aged?.status).toBe('stale');
    expect(aged?.reasons).toEqual([PERPS_REASON.NATIVE_STALE, PERPS_REASON.HIP3_STALE]);
    expect(aged?.readAt).toBe(good?.readAt);

    h.clock.now += PERPS_SNAPSHOT_KEEP_MS;
    expect(await h.service.get()).toBeNull();
  });

  it('serves the new copies as soon as they are back', async () => {
    const h = harness();
    await h.service.get();
    h.native.copy = null;
    h.hip3.copy = null;
    h.clock.now += PERPS_SNAPSHOT_MEMO_MS;
    await h.service.get();
    h.native.copy = { contexts: FULL_NATIVE, at: h.clock.now };
    h.hip3.copy = { ...FULL_HIP3, readAt: h.clock.now, liveAt: h.clock.now };
    h.clock.now += PERPS_SNAPSHOT_MEMO_MS;
    expect((await h.service.get())?.status).toBe('ok');
  });
});

describe('inputsHealth', () => {
  it('has nothing to say when no input is present', () => {
    expect(inputsHealth({ present: false, at: null }, { present: false, at: null }, T0)).toBeNull();
  });

  it('puts a missing input before an old one', () => {
    const health = inputsHealth({ present: true, at: T0 - NATIVE_STALE_AFTER_MS - 5 }, { present: false, at: null }, T0);
    expect(health).toEqual({ status: 'partial', reasons: [PERPS_REASON.NATIVE_STALE, PERPS_REASON.HIP3_NO_COPY], readAt: T0 - NATIVE_STALE_AFTER_MS - 5 });
  });
});
