jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalAggregate: {}, prismaHistoricalPages: {} }));
import { HIP3_HISTORY_ACTIVE_S, HIP3_HISTORY_ALL_MAX_DAYS, HIP3_HISTORY_TIMEOUT_MS, hip3HistoryViewKey } from '../../../src/constants/hip3';
import { hip3HistoryViewSchema } from '../../../src/contracts/hip3/history';
import type { ViewDef } from '../../../src/core/viewScheduler';
import { DAY_MS } from '../../../src/services/perps/perps.history';
import { HIP3_HISTORY_RANGE_KEYS, Hip3HistoryViews } from '../../../src/services/hip3/hip3.history.service';
import { Hip3HistoryAnswerService, type Hip3HistoryAnswerDeps } from '../../../src/services/hip3/hip3.history.answer.service';
import { RECORDED_AT } from '../../fixtures/hip3/overview-inputs';
import { dexHourSumsOf, firstHourOf, recordedHistoryView, syntheticDexTable } from '../../fixtures/hip3/history-inputs';
import { knownDexes } from '../../../src/services/hip3/hip3.registry';
import type { HistoryCopy } from '../../../src/services/hip3/hip3.history';

const NOW = RECORDED_AT - 60_000;
const rows = syntheticDexTable({ now: NOW });

function views(overrides: { peek?: jest.Mock; first?: number | null } = {}) {
  const readDexDays = jest.fn(async (from: number, to: number) => dexHourSumsOf(rows, from, to));
  const readFirstHip3Hour = jest.fn(async () => (overrides.first === undefined ? firstHourOf(rows) : overrides.first));
  const peek = overrides.peek ?? jest.fn(async () => null);
  const service = new Hip3HistoryViews({ repository: { readDexDays, readFirstHip3Hour }, scheduler: { peek } as never, now: () => NOW });
  return { service, readDexDays, readFirstHip3Hour, peek };
}

describe('the four views of the history', () => {
  it('are keyed by range, computed only while watched, never idle, and the key space is those four', () => {
    const { service } = views();
    expect(HIP3_HISTORY_RANGE_KEYS).toEqual(['7d', '30d', '90d', 'all']);
    const defs = HIP3_HISTORY_RANGE_KEYS.map((range) => service.view(range));
    expect(defs.map((def) => def.key)).toEqual(['hip3:history:v1:7d', 'hip3:history:v1:30d', 'hip3:history:v1:90d', 'hip3:history:v1:all']);
    expect(defs.every((def) => def.cadence.activeS === HIP3_HISTORY_ACTIVE_S && def.cadence.idleS === 0)).toBe(true);
    expect(service.view('30d').key).toBe(hip3HistoryViewKey('30d'));
  });

  it('compute with two bounded reads, the first hour then the days, and nothing else', async () => {
    const { service, readDexDays, readFirstHip3Hour } = views();
    const view = hip3HistoryViewSchema.parse(await service.compute('30d'));
    expect(readFirstHip3Hour).toHaveBeenCalledTimes(1);
    expect(readFirstHip3Hour).toHaveBeenCalledWith({ timeoutMs: HIP3_HISTORY_TIMEOUT_MS });
    expect(readDexDays).toHaveBeenCalledTimes(1);
    const [from, to, limits] = readDexDays.mock.calls[0] as unknown as [number, number, { timeoutMs: number }];
    expect([from, to, limits]).toEqual([Math.floor(NOW / DAY_MS) * DAY_MS - 30 * DAY_MS, Math.floor(NOW / DAY_MS) * DAY_MS, { timeoutMs: HIP3_HISTORY_TIMEOUT_MS }]);
    expect(view.days).toHaveLength(31);
    expect(view).toEqual(recordedHistoryView('30d'));
  });

  it('read `all` as one query from the first day of the table, never further back than 400 days', async () => {
    const { service, readDexDays } = views();
    await service.compute('all');
    expect(readDexDays).toHaveBeenCalledTimes(1);
    expect(readDexDays.mock.calls[0][0]).toBe(Math.floor(NOW / DAY_MS) * DAY_MS - 30 * DAY_MS);
    const old = views({ first: NOW - 900 * DAY_MS });
    await old.service.compute('all');
    expect(old.readDexDays.mock.calls[0][0]).toBe(Math.floor(NOW / DAY_MS) * DAY_MS - HIP3_HISTORY_ALL_MAX_DAYS * DAY_MS);
  });

  it('let a failed read go up, so the scheduler keeps its last value', async () => {
    const { service, readDexDays } = views();
    readDexDays.mockRejectedValueOnce(new Error('statement timeout'));
    await expect(service.compute('7d')).rejects.toThrow('statement timeout');
  });

  it('peek marks the view as watched without computing it, and gives its copy with the time it was computed', async () => {
    const stored = recordedHistoryView('30d');
    const peek = jest.fn(async (def: ViewDef<unknown>) => ({ data: stored, computedAt: new Date(NOW).toISOString(), def }));
    const { service, readDexDays } = views({ peek });
    const copy = await service.peek('30d');
    expect(copy).toEqual({ view: stored, computedAt: NOW });
    expect(peek).toHaveBeenCalledTimes(1);
    expect((peek.mock.calls[0][0] as ViewDef<unknown>).key).toBe('hip3:history:v1:30d');
    expect(readDexDays).not.toHaveBeenCalled();
    // The stored value is checked against its shape once per copy: the next look hands over the same parsed view.
    expect((await service.peek('30d'))?.view).toBe(copy?.view);
  });

  it('peek answers null with no value, and refuses a stored value that does not match the shape', async () => {
    expect(await views().service.peek('7d')).toBeNull();
    const peek = jest.fn(async () => ({ data: { range: '7d', days: 'nope' }, computedAt: new Date(NOW).toISOString() }));
    expect(await views({ peek }).service.peek('7d')).toBeNull();
  });
});

describe('the answers held by the answer service', () => {
  const infosDigest = null;
  function answers(o: { copy?: HistoryCopy | null; enabled?: boolean; historyEnabled?: boolean; registry?: boolean; now?: () => number } = {}) {
    const copy = o.copy === undefined ? { view: recordedHistoryView('30d'), computedAt: NOW } : o.copy;
    const peek = jest.fn(async () => copy);
    const registry = jest.fn(async () => (o.registry === false ? null : knownDexes(['xyz', 'io', 'cash'], [], [], [])));
    const deps: Hip3HistoryAnswerDeps = {
      views: { peek },
      registry,
      digest: async () => infosDigest,
      enabled: () => o.enabled ?? true,
      historyEnabled: () => o.historyEnabled ?? true,
      now: o.now ?? (() => NOW + 1_000),
    };
    return { service: new Hip3HistoryAnswerService(deps), peek, registry };
  }

  it('resolve the DEX before touching the view: an unknown code never reaches the scheduler', async () => {
    const { service, peek } = answers();
    expect(await service.getDex('nope', '30d')).toEqual({ kind: 'unknown_dex' });
    expect(peek).not.toHaveBeenCalled();
    expect((await service.getDex('XYZ', '30d')).kind).toBe('ok');
  });

  it('say disabled before reading anything, no_copy without a value, unavailable without a registry', async () => {
    const off = answers({ historyEnabled: false });
    expect(await off.service.getSection('30d')).toEqual({ kind: 'disabled' });
    expect(await off.service.getDex('xyz', '30d')).toEqual({ kind: 'disabled' });
    expect(off.registry).not.toHaveBeenCalled();
    expect(off.peek).not.toHaveBeenCalled();
    expect(await answers({ enabled: false }).service.getSection('7d')).toEqual({ kind: 'disabled' });
    expect(await answers({ copy: null }).service.getSection('30d')).toEqual({ kind: 'no_copy' });
    expect(await answers({ copy: null }).service.getDex('xyz', '30d')).toEqual({ kind: 'no_copy' });
    expect(await answers({ registry: false }).service.getDex('xyz', '30d')).toEqual({ kind: 'unavailable' });
  });

  it('hold one serialized answer per copy: the same object while nothing moves, a new one with a newer copy or once it is stale', async () => {
    let clock = NOW + 1_000;
    let copy: HistoryCopy = { view: recordedHistoryView('30d'), computedAt: NOW };
    const peek = jest.fn(async () => copy);
    const service = new Hip3HistoryAnswerService({ views: { peek }, registry: async () => knownDexes(['xyz'], [], [], []), digest: async () => null, enabled: () => true, historyEnabled: () => true, now: () => clock });
    const answerOf = async () => {
      const outcome = await service.getSection('30d');
      if (outcome.kind !== 'ok') throw new Error('no answer');
      return outcome.answer;
    };
    const first = await answerOf();
    expect(await answerOf()).toBe(first);
    clock += 5 * 60_000;
    expect(await answerOf()).toBe(first);
    clock += 6 * 60_000;
    const stale = await answerOf();
    expect(stale).not.toBe(first);
    expect(stale.etag).not.toBe(first.etag);
    copy = { view: recordedHistoryView('30d'), computedAt: NOW + 5 * 60_000 };
    clock = NOW + 5 * 60_000 + 1_000;
    expect(await answerOf()).not.toBe(stale);
  });

  it('hold at most one answer per range and per DEX of the registry, whatever the codes asked', async () => {
    const { service } = answers();
    for (const code of ['xyz', 'XYZ', 'Xyz', 'io', 'cash', 'nope', 'zzz']) await service.getDex(code, '30d');
    const held = (service as unknown as { held: Map<string, unknown> }).held;
    expect([...held.keys()].sort()).toEqual(['cash|30d', 'io|30d', 'xyz|30d']);
  });
});
