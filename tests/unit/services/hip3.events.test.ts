/**
 * The pure rules of the HIP-3 events journal: what the engine writes, what it never writes, how the fit copies become
 * readings, and what the view says. The tracker, the view service and the route have their own files.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
import { HIP3_EVENTS_CONFIRM_MS, HIP3_EVENTS_VIEW_STALE_AFTER_MS } from '../../../src/constants/hip3.events';
import { hip3EventsViewSchema, type Hip3EventsView } from '../../../src/contracts/hip3/events';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { readingsOf } from '../../../src/services/hip3/hip3.events.copies';
import { diffEvents, fitValue, isQuiet, minuteOf, seedState, valueOf, type Hip3EventsState, type Hip3Reading } from '../../../src/services/hip3/hip3.events';
import { eventsBlock, filterRows, haltedSinceOf, type EventsCopy } from '../../../src/services/hip3/hip3.events.view';
import type { Hip3DigestRead } from '../../../src/services/hip3/hip3.digest.service';
import { dexsInput, recordedReference } from '../../fixtures/hip3/dexs-inputs';
import { RECORDED_AT } from '../../fixtures/hip3/overview-inputs';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 9, 10, 0, 17);

const reading = (family: Hip3Reading['family'], dex: string, value: string | null): Hip3Reading => ({ family, dex, value });

/** Runs the looks in order, one per minute from `T0`, and collects every event. */
function run(looks: Array<Hip3Reading[] | null>, startAt = T0): { events: ReturnType<typeof diffEvents>['events']; state: Hip3EventsState } {
  let state: Hip3EventsState | null = null;
  const events: ReturnType<typeof diffEvents>['events'] = [];
  looks.forEach((readings, index) => {
    if (readings === null) return;
    const at = startAt + index * MIN;
    if (state === null) {
      state = seedState({ at, readings });
      return;
    }
    const diff = diffEvents(state, readings, at);
    events.push(...diff.events);
    state = diff.state;
  });
  if (state === null) throw new Error('no look');
  return { events, state };
}

const repeat = <T>(value: T, times: number): T[] => Array.from({ length: times }, () => value);

describe('a change to write', () => {
  it('writes nothing on a first reading, whatever it holds', () => {
    const state = seedState({ at: T0, readings: [reading('status', 'xyz', 'halted'), reading('listed', 'xyz', 'listed'), reading('cap', 'xyz', '1000')] });
    expect(Object.keys(state.subjects).sort()).toEqual(['cap|xyz', 'listed|xyz', 'status|xyz']);
  });

  it('writes a halt only once it held ten minutes, with the minute it was first seen and the moment it was confirmed', () => {
    const active = [reading('status', 'xyz', 'active')];
    const halted = [reading('status', 'xyz', 'halted')];
    // Looks 0 (seed), 1..10 active; halted from look 11 for 11 looks (11..21): confirmed at look 21 = 10 minutes after look 11.
    const { events } = run([...repeat(active, 11), ...repeat(halted, 11)]);
    expect(events).toEqual([{ time: minuteOf(T0 + 11 * MIN), confirmedAt: T0 + 21 * MIN, dex: 'xyz', kind: 'dex_halted', from: 'active', to: 'halted', source: 'digest' }]);
  });

  it('writes nothing for a change that held 9 minutes and came back: a flap', () => {
    const { events, state } = run([[reading('status', 'xyz', 'active')], ...repeat([reading('status', 'xyz', 'halted')], 10), ...repeat([reading('status', 'xyz', 'active')], 3)]);
    expect(events).toEqual([]);
    expect(state.subjects['status|xyz']).toEqual({ value: 'active', candidate: null });
  });

  it('starts the wait again after a hole in the looks longer than the confirmation time', () => {
    const active = [reading('status', 'xyz', 'active')];
    const halted = [reading('status', 'xyz', 'halted')];
    // seed, halted at 1 and 2, no look for 15 minutes, halted again at 18..19: only 1 minute of looks since the hole.
    const looks: Array<Hip3Reading[] | null> = [active, halted, halted, ...repeat(null, 15), halted, halted];
    expect(run(looks).events).toEqual([]);
  });

  it('writes no event when a copy is missing for an hour and comes back with the same facts (nothing "disappeared")', () => {
    const registry = [reading('stake', 'xyz', '600000'), reading('withdrawal', 'xyz', '0')];
    const others = [reading('status', 'xyz', 'active')];
    const looks: Array<Hip3Reading[] | null> = [[...others, ...registry], ...repeat(others, 60), [...others, ...registry], [...others, ...registry]];
    const { events, state } = run(looks);
    expect(events).toEqual([]);
    expect(state.subjects['stake|xyz']).toEqual({ value: '600000', candidate: null });
  });

  it('keeps a fact the copy no longer lists as it was: a DEX missing from a copy is not a DEX that left', () => {
    const { events, state } = run([[reading('cap', 'xyz', '1000'), reading('cap', 'io', '500')], ...repeat([reading('cap', 'io', '500')], 30)]);
    expect(events).toEqual([]);
    expect(state.subjects['cap|xyz']?.value).toBe('1000');
  });

  it('seeds a family silently when its copy first becomes fit after the journal began', () => {
    const base = [reading('status', 'xyz', 'active')];
    const { events, state } = run([base, base, [...base, reading('cap', 'xyz', '1000')], ...repeat([...base, reading('cap', 'xyz', '1000')], 20)]);
    expect(events).toEqual([]);
    expect(state.families).toEqual(expect.arrayContaining(['status', 'cap']));
  });

  it('writes the fee scale, the growth mode, the roles and the cap, each from the copy that proves it', () => {
    const before = [reading('fee_scale', 'xyz', '1'), reading('growth', 'xyz', '2'), reading('deployer', 'xyz', '0xaa'), reading('oracle_updater', 'xyz', '0xbb'), reading('fee_recipient', 'xyz', '0xcc'), reading('sub_deployers', 'xyz', '1 #aaaa'), reading('cap', 'xyz', '1000')];
    const after = [reading('fee_scale', 'xyz', '0.5-1'), reading('growth', 'xyz', '3'), reading('deployer', 'xyz', '0xdd'), reading('oracle_updater', 'xyz', '0xee'), reading('fee_recipient', 'xyz', '0xff'), reading('sub_deployers', 'xyz', '2 #bbbb'), reading('cap', 'xyz', '2000')];
    const { events } = run([before, ...repeat(after, 11)]);
    expect(events.map((event) => [event.kind, event.from, event.to, event.source])).toEqual([
      ['fee_scale', '1', '0.5-1', 'metas'],
      ['growth_mode', '2', '3', 'metas'],
      ['deployer_changed', '0xaa', '0xdd', 'caps'],
      ['oracle_updater_changed', '0xbb', '0xee', 'caps'],
      ['fee_recipient_changed', '0xcc', '0xff', 'caps'],
      ['sub_deployers_changed', '1 #aaaa', '2 #bbbb', 'caps'],
      ['cap_changed', '1000', '2000', 'limits'],
    ]);
  });

  it('writes a DEX that appears as dex_listed with no value, but not the DEX the journal began with', () => {
    const { events } = run([[reading('listed', 'xyz', 'listed')], ...repeat([reading('listed', 'xyz', 'listed'), reading('listed', 'new', 'listed')], 11)]);
    expect(events.map((event) => [event.dex, event.kind, event.from, event.to, event.source])).toEqual([['new', 'dex_listed', null, null, 'caps']]);
    expect(events[0].time).toBe(minuteOf(T0 + MIN));
  });

  it('writes the stake only when it falls under the required line, and the withdrawal only when the queue starts', () => {
    const high = [reading('stake', 'xyz', '600000'), reading('withdrawal', 'xyz', '0')];
    const low = [reading('stake', 'xyz', '400000'), reading('withdrawal', 'xyz', '5')];
    const { events } = run([high, ...repeat(low, 11)]);
    expect(events.map((event) => [event.kind, event.from, event.to])).toEqual([['stake_low', '600000', '400000'], ['stake_withdrawal', '0', '5']]);
    // Back above the line and the queue emptied: only the baseline moves.
    const back = run([low, ...repeat(high, 11)]);
    expect(back.events).toEqual([]);
    expect(back.state.subjects['stake|xyz']?.value).toBe('600000');
  });

  it('gives the same event minute again after a restart: the key of a replay is the same', () => {
    const base = [reading('cap', 'xyz', '1000')];
    const changed = [reading('cap', 'xyz', '2000')];
    const first = run([base, ...repeat(changed, 11)]);
    // The same change seen again from the older state, a minute later: same minute, so the table refuses it.
    const stateBefore = diffEvents(seedState({ at: T0, readings: base }), changed, T0 + MIN).state;
    const replay = diffEvents(stateBefore, changed, T0 + 11 * MIN);
    expect(replay.events).toHaveLength(1);
    expect([replay.events[0].dex, replay.events[0].kind, replay.events[0].time]).toEqual([first.events[0].dex, first.events[0].kind, first.events[0].time]);
  });

  it('is quiet when nothing differs and not quiet while a change waits out its confirmation', () => {
    const state = seedState({ at: T0, readings: [reading('cap', 'xyz', '1000')] });
    expect(isQuiet(state, { at: T0 + MIN, readings: [reading('cap', 'xyz', '1000')] })).toBe(true);
    expect(isQuiet(state, { at: T0 + MIN, readings: [reading('cap', 'xyz', '2000')] })).toBe(false);
    expect(HIP3_EVENTS_CONFIRM_MS).toBe(10 * MIN);
  });

  it('writes values the column can take', () => {
    expect(fitValue('x'.repeat(100))).toHaveLength(64);
    expect(fitValue(null)).toBeNull();
    expect(valueOf.pending(0.4)).toBe('1');
    expect(valueOf.address('0xAbC')).toBe('0xabc');
    expect(valueOf.subDeployers([{ permission: 'a', addresses: ['0xB', '0xC'] }])).toBe(valueOf.subDeployers([{ permission: 'a', addresses: ['0xc', '0xb'] }]));
    expect(valueOf.subDeployers([{ permission: 'a', addresses: ['0xB'] }])).not.toBe(valueOf.subDeployers([{ permission: 'a', addresses: ['0xC'] }]));
  });
});

describe('the readings of the copies', () => {
  const read = async (o: Parameters<typeof dexsInput>[0] = {}): Promise<Hip3DigestRead> => {
    const input = await dexsInput(o);
    return { snapshot: input.snapshot!, built: input.built, metas: input.metas, metasReadAt: input.metasReadAt, tokenNamesReadAt: input.tokenNamesReadAt, key: 'k' };
  };
  const families = (readings: Hip3Reading[]): string[] => [...new Set(readings.map((entry) => entry.family))].sort();

  it('reads every family of every DEX from fit copies', async () => {
    const readings = readingsOf(await read(), recordedReference(), RECORDED_AT);
    expect(families(readings)).toEqual(['cap', 'deployer', 'fee_recipient', 'fee_scale', 'growth', 'listed', 'oracle_updater', 'stake', 'status', 'sub_deployers', 'withdrawal']);
    expect(readings.every((entry) => entry.value !== null && entry.dex === entry.dex.toLowerCase())).toBe(true);
    expect(readings.find((entry) => entry.family === 'status' && entry.dex === 'hyna')?.value).toBe('halted');
  });

  it('leaves out the family of a copy that is missing, as no reading and not as an empty one', async () => {
    const digest = await read();
    expect(families(readingsOf(digest, recordedReference({ registry: false }), RECORDED_AT))).not.toEqual(expect.arrayContaining(['stake']));
    expect(families(readingsOf(digest, recordedReference({ limits: false }), RECORDED_AT))).not.toContain('cap');
    const noCaps = families(readingsOf(digest, recordedReference({ capsCopy: false }), RECORDED_AT));
    for (const family of ['listed', 'deployer', 'oracle_updater', 'fee_recipient', 'sub_deployers', 'stake', 'withdrawal']) expect(noCaps).not.toContain(family);
    expect(readingsOf(null, recordedReference({ registry: false, capsCopy: false, limits: false }), RECORDED_AT)).toEqual([]);
  });

  it('leaves out the metas of a copy past its limit and the digest of an unfit snapshot', async () => {
    const digest = await read();
    const old = { ...digest, metas: digest.metas ? { ...digest.metas, readAt: RECORDED_AT - 60 * MIN } : null };
    expect(families(readingsOf(old, recordedReference(), RECORDED_AT))).not.toEqual(expect.arrayContaining(['fee_scale', 'growth']));
    const noMetas = await read({ metas: false });
    expect(families(readingsOf(noMetas, recordedReference(), RECORDED_AT))).not.toContain('growth');
    const unfit = await read({ age: 60 * MIN });
    expect(families(readingsOf(unfit, recordedReference(), RECORDED_AT))).not.toContain('status');
  });

  it('leaves out the old role fields of a caps copy that predates them (no role reading is an empty role)', async () => {
    const readings = readingsOf(await read(), recordedReference({ oldCaps: true }), RECORDED_AT);
    for (const family of ['deployer', 'oracle_updater', 'fee_recipient', 'sub_deployers', 'stake', 'withdrawal']) expect(readings.some((entry) => entry.family === family)).toBe(false);
    expect(readings.some((entry) => entry.family === 'listed')).toBe(true);
  });
});

const viewOf = (over: Partial<Hip3EventsView> = {}): Hip3EventsView =>
  hip3EventsViewSchema.parse({
    rows: [
      { time: T0 + 5 * MIN, confirmedAt: T0 + 15 * MIN, scope: 'dex', dex: 'xyz', market: null, kind: 'dex_halted', from: 'active', to: 'halted', source: 'digest' },
      { time: T0 + 4 * MIN, confirmedAt: null, scope: 'market', dex: 'xyz', market: 'xyz:SOXL', kind: 'leverage', from: '10', to: '5', source: 'market_journal' },
      { time: T0 + MIN, confirmedAt: T0 + 11 * MIN, scope: 'dex', dex: 'io', kind: 'cap_changed', market: null, from: '1', to: '2', source: 'limits' },
    ],
    halts: { xyz: { kind: 'dex_halted', time: T0 + 5 * MIN, confirmedAt: T0 + 15 * MIN } },
    since: T0 - 3_600_000,
    lookedAt: T0 + 20 * MIN,
    ...over,
  });

describe('the view', () => {
  const copyAt = (computedAt: number, over: Partial<Hip3EventsView> = {}): EventsCopy => ({ view: viewOf(over), computedAt });
  const same = (code: string): string => code;

  it('filters in memory by DEX and by kind and counts what matched', () => {
    const view = viewOf();
    expect(filterRows(view, { dex: null, kind: null }, same)).toMatchObject({ matching: 3 });
    expect(filterRows(view, { dex: 'xyz', kind: null }, same).rows.map((row) => row.kind)).toEqual(['dex_halted', 'leverage']);
    expect(filterRows(view, { dex: null, kind: 'cap_changed' }, same).rows.map((row) => row.dex)).toEqual(['io']);
    expect(filterRows(view, { dex: 'xyz', kind: 'cap_changed' }, same)).toEqual({ matching: 0, rows: [] });
  });

  it('is ok with the rows, stale when computed long ago, stale when the tracker is not looking, partial before the journal began, unavailable without a copy', () => {
    const now = T0 + 21 * MIN;
    expect(eventsBlock(copyAt(now - MIN), { dex: null, kind: null }, same, now)).toMatchObject({ status: 'ok', reasons: [], data: { matching: 3 } });
    expect(eventsBlock(copyAt(now - HIP3_EVENTS_VIEW_STALE_AFTER_MS - 1), { dex: null, kind: null }, same, now)).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.EVENTS_STALE] });
    expect(eventsBlock(copyAt(now - MIN, { lookedAt: now - 11 * MIN }), { dex: null, kind: null }, same, now)).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.EVENTS_NOT_LOOKING] });
    expect(eventsBlock(copyAt(now - MIN, { since: null, rows: [], halts: {}, lookedAt: null }), { dex: null, kind: null }, same, now)).toMatchObject({ status: 'partial', reasons: [HIP3_REASON.EVENTS_NOT_STARTED] });
    expect(eventsBlock(null, { dex: null, kind: null }, same, now)).toMatchObject({ status: 'unavailable', data: null, reasons: [HIP3_REASON.EVENTS_NO_COPY] });
  });

  it('gives the halt date only from a halt event, and the reason otherwise, never a guess', () => {
    const copy = copyAt(T0 + 20 * MIN);
    expect(haltedSinceOf(copy, true, 'XYZ')).toEqual({ haltedSince: T0 + 5 * MIN, reason: null });
    expect(haltedSinceOf(copy, true, 'hyna')).toEqual({ haltedSince: null, reason: HIP3_REASON.HALTED_SINCE_NOT_SEEN });
    const resumed = copyAt(T0 + 20 * MIN, { halts: { xyz: { kind: 'dex_resumed', time: T0 + 9 * MIN, confirmedAt: T0 + 19 * MIN } } });
    expect(haltedSinceOf(resumed, true, 'xyz')).toEqual({ haltedSince: null, reason: HIP3_REASON.HALTED_SINCE_NOT_SEEN });
    expect(haltedSinceOf(copyAt(T0, { since: null }), true, 'xyz')).toEqual({ haltedSince: null, reason: HIP3_REASON.EVENTS_NOT_STARTED });
    expect(haltedSinceOf(null, true, 'xyz')).toEqual({ haltedSince: null, reason: HIP3_REASON.EVENTS_NO_COPY });
    expect(haltedSinceOf(copy, false, 'xyz')).toEqual({ haltedSince: null, reason: HIP3_REASON.EVENTS_OFF });
  });
});
