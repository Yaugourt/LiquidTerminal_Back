/**
 * The HIP-3 events tracker, its view and its answer with fakes: no event on a first run, a change written once after its
 * confirmation, no duplicate after a restart or with a second instance, a held lock, a failed write repeated, a copy
 * missing for an hour that writes nothing, a quiet look that touches neither the lock nor the store, and an answer that
 * runs no query.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));

import { HIP3_EVENTS_VIEW_ROWS } from '../../../src/constants/hip3.events';
import type { Hip3EventRow } from '../../../src/contracts/hip3/events';
import type { Hip3Reference } from '../../../src/contracts/hip3/registry';
import { Hip3EventsAnswerService } from '../../../src/services/hip3/hip3.events.answer.service';
import type { Hip3DigestRead } from '../../../src/services/hip3/hip3.digest.service';
import type { Hip3EventsDeps } from '../../../src/services/hip3/hip3.events.service';
import { Hip3EventsService, Hip3EventsTracker } from '../../../src/services/hip3/hip3.events.service';
import { Hip3EventsViews } from '../../../src/services/hip3/hip3.events.views';
import type { Hip3EventsState, NewHip3DexEvent } from '../../../src/services/hip3/hip3.events';
import { knownDexes } from '../../../src/services/hip3/hip3.registry';
import { dexsInput, recordedReference } from '../../fixtures/hip3/dexs-inputs';
import { RECORDED_AT } from '../../fixtures/hip3/overview-inputs';

const MIN = 60_000;

/** The shared Redis and database, as two instances would see them. */
class SharedWorld {
  public state: Hip3EventsState | null = null;
  public since: number | null = null;
  public look: number | null = null;
  public locked = false;
  public stateReads = 0;
  public stateWrites = 0;
  public lockCalls = 0;
  public journal = new Map<string, NewHip3DexEvent>();
  public insertCalls = 0;
  public failInserts = 0;
  public refreshes = 0;
  public failRefresh = false;
  public redisDown = false;

  public tracker(digest: () => Hip3DigestRead | null, reference: () => Hip3Reference, clock: { t: number }): Hip3EventsTracker {
    const deps: Hip3EventsDeps = {
      digest: async () => digest(),
      reference: async () => reference(),
      store: {
        readState: async () => {
          this.stateReads++;
          if (this.redisDown) throw new Error('Redis is not available');
          return this.state === null ? null : (JSON.parse(JSON.stringify(this.state)) as Hip3EventsState);
        },
        writeState: async (state) => {
          this.stateWrites++;
          this.state = JSON.parse(JSON.stringify(state)) as Hip3EventsState;
        },
        writeSince: async (ms) => {
          this.since = ms;
        },
      },
      repository: {
        insertEvents: async (events) => {
          this.insertCalls++;
          if (this.failInserts > 0) {
            this.failInserts--;
            throw new Error('database down');
          }
          let written = 0;
          for (const event of events) {
            const key = `${event.dex}|${event.kind}|${event.time}`;
            if (!this.journal.has(key)) {
              this.journal.set(key, event);
              written++;
            }
          }
          return written;
        },
      },
      lock: async (_key, _ttl, run) => {
        this.lockCalls++;
        if (this.locked) return false;
        this.locked = true;
        try {
          await run();
        } finally {
          this.locked = false;
        }
        return true;
      },
      now: () => clock.t,
      heartbeat: async (ms) => {
        this.look = ms;
      },
      refreshView: async () => {
        this.refreshes++;
        if (this.failRefresh) throw new Error('view not refreshed');
      },
    };
    return new Hip3EventsTracker(deps);
  }
}

async function digestRead(): Promise<Hip3DigestRead> {
  const input = await dexsInput();
  return { snapshot: input.snapshot!, built: input.built, metas: input.metas, metasReadAt: input.metasReadAt, tokenNamesReadAt: input.tokenNamesReadAt, key: 'k' };
}

/** A reference whose ceiling of one DEX is changed, to give the tracker a change to write. */
function referenceWithCap(dex: string, totalOiCapUsd: number, now: number): Hip3Reference {
  const reference = recordedReference({ now });
  const limits = reference.limits.data;
  if (!limits) throw new Error('no limits in the recorded reference');
  return { ...reference, limits: { ...reference.limits, data: { ...limits, dexes: { ...limits.dexes, [dex]: { ...limits.dexes[dex], readAt: now - MIN, totalOiCapUsd } } } } };
}

describe('the events tracker', () => {
  const T0 = RECORDED_AT;

  it('stores the state on a first run, writes no event, and records the look and the start', async () => {
    const world = new SharedWorld();
    const digest = await digestRead();
    const clock = { t: T0 };
    await world.tracker(() => digest, () => recordedReference({ now: T0 }), clock).tick();
    expect(world.state && Object.keys(world.state.subjects).length).toBeGreaterThan(50);
    expect(world.since).toBe(T0);
    expect(world.look).toBe(T0);
    expect(world.insertCalls).toBe(0);
    expect(world.refreshes).toBe(0);
  });

  it('writes a cap change once it held ten minutes, refreshes the view, and a restart or a second instance adds nothing', async () => {
    const world = new SharedWorld();
    const digest = await digestRead();
    const clock = { t: T0 };
    let reference = recordedReference({ now: T0 });
    const first = world.tracker(() => digest, () => reference, clock);
    await first.tick();
    const dex = Object.keys(reference.limits.data!.dexes)[0];
    const was = reference.limits.data!.dexes[dex].totalOiCapUsd;
    for (let minute = 1; minute <= 11; minute++) {
      clock.t = T0 + minute * MIN;
      reference = referenceWithCap(dex, was + 1_000_000, clock.t);
      await first.tick();
    }
    const events = [...world.journal.values()];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ dex: dex.toLowerCase(), kind: 'cap_changed', from: String(Math.round(was)), to: String(Math.round(was + 1_000_000)), source: 'limits', time: T0 + MIN, confirmedAt: T0 + 11 * MIN });
    expect(world.refreshes).toBe(1);

    // A restart reads the stored state and finds nothing to do.
    clock.t += MIN;
    reference = referenceWithCap(dex, was + 1_000_000, clock.t);
    await world.tracker(() => digest, () => reference, clock).tick();
    expect(world.journal.size).toBe(1);

    // A second instance that saw the same change from the old state: the journal's key refuses it.
    const changed = JSON.parse(JSON.stringify(world.state)) as Hip3EventsState;
    changed.subjects[`cap|${dex.toLowerCase()}`] = { value: String(Math.round(was)), candidate: { value: String(Math.round(was + 1_000_000)), firstSeenAt: T0 + MIN, lastSeenAt: T0 + 20 * MIN } };
    world.state = changed;
    clock.t = T0 + 21 * MIN;
    reference = referenceWithCap(dex, was + 1_000_000, clock.t);
    await world.tracker(() => digest, () => reference, clock).tick();
    expect(world.insertCalls).toBe(2);
    expect(world.journal.size).toBe(1);
  });

  it('writes nothing when the registry copy is missing for an hour and comes back', async () => {
    const world = new SharedWorld();
    const digest = await digestRead();
    const clock = { t: T0 };
    const tracker = world.tracker(() => digest, () => recordedReference({ now: clock.t }), clock);
    await tracker.tick();
    const seeded = JSON.stringify(world.state);
    const withoutRegistry = world.tracker(() => digest, () => recordedReference({ now: clock.t, registry: false }), clock);
    for (let minute = 1; minute <= 60; minute++) {
      clock.t = T0 + minute * MIN;
      await withoutRegistry.tick();
    }
    clock.t = T0 + 61 * MIN;
    await world.tracker(() => digest, () => recordedReference({ now: clock.t }), clock).tick();
    expect(world.journal.size).toBe(0);
    expect(world.insertCalls).toBe(0);
    expect(Object.keys(JSON.parse(seeded).subjects).filter((key) => key.startsWith('stake|')).length).toBeGreaterThan(0);
    expect(Object.keys(world.state!.subjects).filter((key) => key.startsWith('stake|')).length).toBeGreaterThan(0);
  });

  it('does nothing and records no look when no copy is fit to read', async () => {
    const world = new SharedWorld();
    const clock = { t: T0 };
    await world.tracker(() => null, () => recordedReference({ now: T0, registry: false, capsCopy: false, limits: false }), clock).tick();
    expect(world.stateReads).toBe(0);
    expect(world.look).toBeNull();
    expect(world.lockCalls).toBe(0);
  });

  it('takes neither the lock nor the store on a quiet look', async () => {
    const world = new SharedWorld();
    const digest = await digestRead();
    const clock = { t: T0 };
    const tracker = world.tracker(() => digest, () => recordedReference({ now: clock.t }), clock);
    await tracker.tick();
    const [reads, writes, locks] = [world.stateReads, world.stateWrites, world.lockCalls];
    clock.t += MIN;
    await tracker.tick();
    expect([world.stateReads, world.stateWrites, world.lockCalls]).toEqual([reads, writes, locks]);
    expect(world.look).toBe(clock.t);
  });

  it('leaves the state alone and repeats the change when the write fails, and does not undo a write when the view cannot be refreshed', async () => {
    const world = new SharedWorld();
    const digest = await digestRead();
    const clock = { t: T0 };
    let reference = recordedReference({ now: T0 });
    const tracker = world.tracker(() => digest, () => reference, clock);
    await tracker.tick();
    const dex = Object.keys(reference.limits.data!.dexes)[0];
    const was = reference.limits.data!.dexes[dex].totalOiCapUsd;
    world.failInserts = 1;
    world.failRefresh = true;
    for (let minute = 1; minute <= 12; minute++) {
      clock.t = T0 + minute * MIN;
      reference = referenceWithCap(dex, was + 5, clock.t);
      await tracker.tick();
    }
    expect(world.insertCalls).toBeGreaterThanOrEqual(2);
    expect(world.journal.size).toBe(1);
    expect(world.refreshes).toBeGreaterThanOrEqual(1);
  });

  it('does not look at the state when Redis cannot be asked, and starts nothing when the lock is held', async () => {
    const world = new SharedWorld();
    const digest = await digestRead();
    const clock = { t: T0 };
    world.redisDown = true;
    await world.tracker(() => digest, () => recordedReference({ now: T0 }), clock).tick();
    expect(world.state).toBeNull();
    expect(world.since).toBeNull();
    world.redisDown = false;
    world.locked = true;
    await world.tracker(() => digest, () => recordedReference({ now: T0 }), clock).tick();
    expect(world.state).toBeNull();
  });
});

describe('the service switches', () => {
  afterEach(() => {
    delete process.env.HIP3_EVENTS_ENABLED;
    delete process.env.HIP3_ENABLED;
  });

  it('starts no look with HIP3_EVENTS_ENABLED=false or HIP3_ENABLED=false', () => {
    const digest = jest.fn(async () => null);
    const service = new Hip3EventsService({ digest, reference: async () => recordedReference() } as unknown as Hip3EventsDeps);
    process.env.HIP3_EVENTS_ENABLED = 'false';
    service.startPolling();
    delete process.env.HIP3_EVENTS_ENABLED;
    process.env.HIP3_ENABLED = 'false';
    service.startPolling();
    service.stopPolling();
    expect(digest).not.toHaveBeenCalled();
  });
});

describe('the view', () => {
  const rows: Hip3EventRow[] = [{ time: RECORDED_AT, confirmedAt: RECORDED_AT + MIN, scope: 'dex', dex: 'xyz', market: null, kind: 'dex_halted', from: 'active', to: 'halted', source: 'digest' }];

  it('reads two bounded lists, the halts and the two moments, and keeps the tracker moments as numbers', async () => {
    const readRecent = jest.fn(async () => rows);
    const readLatestHalts = jest.fn(async () => ({ xyz: { kind: 'dex_halted' as const, time: RECORDED_AT, confirmedAt: RECORDED_AT + MIN } }));
    const views = new Hip3EventsViews({ repository: { readRecent, readLatestHalts }, scheduler: { peek: jest.fn(), refresh: jest.fn() }, readMoments: async () => ({ since: String(RECORDED_AT - 3_600_000), look: 'not a number' }), now: () => RECORDED_AT });
    const view = await views.compute();
    expect(readRecent).toHaveBeenCalledWith(HIP3_EVENTS_VIEW_ROWS, RECORDED_AT - 90 * 86_400_000, expect.objectContaining({ timeoutMs: expect.any(Number) }));
    expect(view).toEqual({ rows, halts: { xyz: expect.objectContaining({ kind: 'dex_halted' }) }, since: RECORDED_AT - 3_600_000, lookedAt: null });
  });

  it('computes while it is watched and never offers an idle period, and refresh goes through the scheduler', async () => {
    const refresh = jest.fn(async () => undefined);
    const views = new Hip3EventsViews({ repository: { readRecent: jest.fn(), readLatestHalts: jest.fn() }, scheduler: { peek: jest.fn(), refresh }, readMoments: async () => ({ since: null, look: null }), now: () => RECORDED_AT });
    expect(views.view()).toMatchObject({ key: 'hip3:events:v1', cadence: { activeS: 60, idleS: 0 } });
    await views.refresh();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('leaves a stored value that is not of its shape out', async () => {
    const peek = jest.fn(async () => ({ data: { nope: true }, computedAt: new Date(RECORDED_AT).toISOString() }));
    const views = new Hip3EventsViews({ repository: { readRecent: jest.fn(), readLatestHalts: jest.fn() }, scheduler: { peek: peek as never, refresh: jest.fn() }, readMoments: async () => ({ since: null, look: null }), now: () => RECORDED_AT });
    expect(await views.peek()).toBeNull();
  });
});

describe('the answer', () => {
  const view = { rows: [{ time: RECORDED_AT, confirmedAt: RECORDED_AT + MIN, scope: 'dex' as const, dex: 'xyz', market: null, kind: 'dex_halted' as const, from: 'active', to: 'halted', source: 'digest' as const }], halts: {}, since: RECORDED_AT - 3_600_000, lookedAt: RECORDED_AT - MIN };
  const deps = () => {
    const peek = jest.fn(async () => ({ view, computedAt: RECORDED_AT - MIN }));
    const registry = jest.fn(async () => knownDexes(['xyz', 'io']));
    return { peek, registry, deps: { views: { peek }, registry, enabled: () => true, now: () => RECORDED_AT } };
  };

  it('resolves the DEX first: an unknown one reads no view', async () => {
    const d = deps();
    const service = new Hip3EventsAnswerService(d.deps);
    expect(await service.get({ dex: 'nope' })).toEqual({ kind: 'unknown_dex' });
    expect(d.peek).not.toHaveBeenCalled();
  });

  it('answers disabled, warming and unavailable with the right outcome', async () => {
    const d = deps();
    expect(await new Hip3EventsAnswerService({ ...d.deps, enabled: () => false }).get({})).toEqual({ kind: 'disabled' });
    expect(await new Hip3EventsAnswerService({ ...d.deps, views: { peek: async () => null } }).get({})).toEqual({ kind: 'no_copy' });
    expect(await new Hip3EventsAnswerService({ ...d.deps, registry: async () => null }).get({ dex: 'xyz' })).toEqual({ kind: 'unavailable' });
    expect((await new Hip3EventsAnswerService({ ...d.deps, registry: async () => null }).get({})).kind).toBe('ok');
  });

  it('serializes once per copy, per filter and per clock-driven status, and holds one answer per DEX and kind', async () => {
    const d = deps();
    const service = new Hip3EventsAnswerService(d.deps);
    const a = await service.get({});
    const b = await service.get({});
    expect(a.kind === 'ok' && b.kind === 'ok' && a.answer === b.answer).toBe(true);
    const other = await service.get({ dex: 'XYZ', kind: 'dex_halted' });
    expect(other.kind === 'ok' && a.kind === 'ok' && other.answer.etag !== a.answer.etag).toBe(true);
    if (other.kind === 'ok') expect((JSON.parse(other.answer.json) as { data: { query: unknown } }).data.query).toEqual({ dex: 'xyz', kind: 'dex_halted' });
  });
});
