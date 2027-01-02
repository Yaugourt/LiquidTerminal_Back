jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
// No Redis: the scheduler computes in this process, which is all these tests need.
jest.mock('../../../src/core/redis.service', () => ({ redisService: { isHealthy: () => false, getClient: () => ({}) } }));
import { HIP3_TRADERS_ACTIVE_S, HIP3_TRADERS_FAILURE_PAUSE_MS, HIP3_TRADERS_HALTED_S, HIP3_TRADERS_ROWS, hip3TradersViewKey } from '../../../src/constants/hip3';
import { HIP3_REASON } from '../../../src/contracts/hip3/status';
import { hip3TradersSchema } from '../../../src/contracts/hip3/traders';
import { ViewScheduler, type ViewDef } from '../../../src/core/viewScheduler';
import type { Hip3DigestRead } from '../../../src/services/hip3/hip3.digest.service';
import { knownDexes } from '../../../src/services/hip3/hip3.registry';
import { Hip3TradersAnswerService, type Hip3TradersAnswerDeps } from '../../../src/services/hip3/hip3.traders.answer.service';
import { Hip3TradersViews } from '../../../src/services/hip3/hip3.traders.service';
import { MEASURED_AT, MEASURED_XYZ, measuredView } from '../../fixtures/hip3/traders-inputs';

const HOUR = 3_600_000;
const MINUTE = 60_000;

describe('the views of the top traders', () => {
  function views(overrides: { peek?: jest.Mock; getLeaderboard?: jest.Mock; now?: () => number } = {}) {
    const getLeaderboard = overrides.getLeaderboard ?? jest.fn(async () => MEASURED_XYZ);
    const peek = overrides.peek ?? jest.fn(async () => null);
    return { service: new Hip3TradersViews({ source: { getLeaderboard }, scheduler: { peek } as never, now: overrides.now ?? (() => MEASURED_AT) }), getLeaderboard, peek };
  }

  it('are keyed by DEX in lower case, computed only while watched, never idle, hourly for a trading DEX and every six hours for a halted one', () => {
    const { service } = views();
    expect(service.view('xyz', 'active').key).toBe('hip3:traders:v1:xyz');
    expect(service.view('XYZ', 'active').key).toBe(hip3TradersViewKey('xyz'));
    expect(service.view('xyz', 'active').cadence).toEqual({ activeS: HIP3_TRADERS_ACTIVE_S, idleS: 0 });
    expect(service.view('hyna', 'halted').cadence).toEqual({ activeS: HIP3_TRADERS_HALTED_S, idleS: 0 });
    expect(service.view('io', null).cadence.activeS).toBe(HIP3_TRADERS_ACTIVE_S);
    expect(HIP3_TRADERS_ACTIVE_S).toBe(3_600);
    expect(HIP3_TRADERS_HALTED_S).toBe(21_600);
  });

  it('compute makes one read of ten rows in the registry`s spelling and nothing else', async () => {
    const { service, getLeaderboard } = views();
    const view = await service.compute('xyz');
    expect(getLeaderboard).toHaveBeenCalledTimes(1);
    expect(getLeaderboard).toHaveBeenCalledWith({ dex_id: 'xyz', limit: HIP3_TRADERS_ROWS });
    expect(HIP3_TRADERS_ROWS).toBe(10);
    expect(view).toEqual(measuredView('xyz'));
  });

  it('compute lets a failed read go up, and asks nothing again for that DEX for ten minutes, but asks the others', async () => {
    let clock = MEASURED_AT;
    const getLeaderboard = jest.fn(async (): Promise<unknown> => {
      throw new Error('HTTP 502');
    });
    const { service } = views({ getLeaderboard, now: () => clock });
    await expect(service.compute('xyz')).rejects.toThrow('HTTP 502');
    clock += 15_000;
    await expect(service.compute('xyz')).rejects.toThrow('paused after a failed read');
    clock += HIP3_TRADERS_FAILURE_PAUSE_MS - 16_000;
    await expect(service.compute('XYZ')).rejects.toThrow('paused');
    expect(getLeaderboard).toHaveBeenCalledTimes(1);
    await expect(service.compute('io')).rejects.toThrow('HTTP 502');
    expect(getLeaderboard).toHaveBeenCalledTimes(2);
    clock += 1_000;
    await expect(service.compute('xyz')).rejects.toThrow('HTTP 502');
    expect(getLeaderboard).toHaveBeenCalledTimes(3);
    // A read that succeeds clears the pause.
    getLeaderboard.mockResolvedValueOnce(MEASURED_XYZ);
    clock += HIP3_TRADERS_FAILURE_PAUSE_MS;
    await expect(service.compute('xyz')).resolves.toMatchObject({ dex: 'xyz' });
    getLeaderboard.mockRejectedValueOnce(new Error('again'));
    await expect(service.compute('xyz')).rejects.toThrow('again');
  });

  it('compute pauses after an answer that is not a ranking as well: it was billed', async () => {
    const getLeaderboard = jest.fn(async () => ({ success: false }));
    const { service } = views({ getLeaderboard });
    await expect(service.compute('xyz')).rejects.toThrow('not a list');
    await expect(service.compute('xyz')).rejects.toThrow('paused');
    expect(getLeaderboard).toHaveBeenCalledTimes(1);
  });

  it('peek marks the view as watched without computing it, and gives its copy with the time it was computed', async () => {
    const stored = measuredView('xyz');
    const peek = jest.fn(async (def: ViewDef<unknown>) => ({ data: stored, computedAt: new Date(MEASURED_AT).toISOString(), def }));
    const { service, getLeaderboard } = views({ peek });
    const copy = await service.peek('xyz', 'active');
    expect(copy).toEqual({ view: stored, computedAt: MEASURED_AT });
    expect((peek.mock.calls[0][0] as ViewDef<unknown>).key).toBe('hip3:traders:v1:xyz');
    expect(getLeaderboard).not.toHaveBeenCalled();
    expect((await service.peek('xyz', 'active'))?.view).toBe(copy?.view);
  });

  it('peek answers null with no value, and refuses a stored value that does not match the shape', async () => {
    expect(await views().service.peek('xyz', 'active')).toBeNull();
    const peek = jest.fn(async () => ({ data: { dex: 'xyz', rows: 'nope' }, computedAt: new Date(MEASURED_AT).toISOString() }));
    expect(await views({ peek }).service.peek('xyz', 'active')).toBeNull();
  });
});

describe('the views run by the real scheduler', () => {
  beforeEach(() => jest.useFakeTimers({ now: MEASURED_AT }));
  afterEach(() => jest.useRealTimers());

  async function run(source: jest.Mock) {
    const scheduler = new ViewScheduler();
    const service = new Hip3TradersViews({ source: { getLeaderboard: source }, scheduler, now: () => Date.now() });
    scheduler.start();
    return { scheduler, service };
  }
  /** Looks at the view every two minutes for `minutes`, as a page polling it would. */
  async function watch(service: Hip3TradersViews, minutes: number): Promise<void> {
    for (let spent = 0; spent < minutes; spent += 2) {
      await service.peek('xyz', 'active');
      await jest.advanceTimersByTimeAsync(2 * MINUTE);
    }
  }

  it('makes no call at all while nobody looks, however long, then one when somebody does, and no more until an hour has gone', async () => {
    const source = jest.fn(async () => MEASURED_XYZ);
    const { scheduler, service } = await run(source);
    await jest.advanceTimersByTimeAsync(3 * HOUR);
    expect(source).not.toHaveBeenCalled();

    expect(await service.peek('xyz', 'active')).toBeNull();
    expect(source).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2_000);
    expect(source).toHaveBeenCalledTimes(1);
    expect((await service.peek('xyz', 'active'))?.view.rows).toHaveLength(10);

    await watch(service, 58);
    expect(source).toHaveBeenCalledTimes(1);
    await watch(service, 6);
    expect(source).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('stops reading when the page is closed: a DEX nobody looks at for five minutes costs nothing for the rest of the day', async () => {
    const source = jest.fn(async () => MEASURED_XYZ);
    const { scheduler, service } = await run(source);
    await service.peek('xyz', 'active');
    await watch(service, 10);
    expect(source).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(5 * HOUR);
    expect(source).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('keeps the last copy when the provider fails, and asks it far less often than the scheduler would alone', async () => {
    const source = jest.fn(async (): Promise<unknown> => MEASURED_XYZ);
    const { scheduler, service } = await run(source);
    await service.peek('xyz', 'active');
    await jest.advanceTimersByTimeAsync(2_000);
    const firstAt = (await service.peek('xyz', 'active'))?.computedAt;
    expect(firstAt).toBe(MEASURED_AT + 1_000);
    source.mockRejectedValue(new Error('HTTP 502'));
    await watch(service, 58);
    expect(source).toHaveBeenCalledTimes(1);
    const before = source.mock.calls.length;
    // From the first failed read (about an hour after the first) for 30 minutes: reads at +0, +945 s and +1,545 s,
    // where the scheduler's own retries (15, 30, 60, 120, 240, 480, 600 s) would have made eight.
    await watch(service, 34);
    expect(source.mock.calls.length - before).toBe(3);
    expect((await service.peek('xyz', 'active'))?.computedAt).toBe(firstAt);
    expect((await service.peek('xyz', 'active'))?.view.rows).toHaveLength(10);
    scheduler.stop();
  });
});

describe('the answers held by the answer service', () => {
  const NOW = MEASURED_AT + 60_000;
  const digestOf = (status: 'active' | 'halted'): Hip3DigestRead => ({ built: { digest: { dexes: [{ dex: 'xyz', status }, { dex: 'hyna', status: 'halted' }] } } }) as unknown as Hip3DigestRead;

  function answers(o: { copy?: { view: ReturnType<typeof measuredView>; computedAt: number } | null; enabled?: boolean; registry?: boolean; digest?: Hip3DigestRead | null; now?: () => number } = {}) {
    const copy = o.copy === undefined ? { view: measuredView('xyz'), computedAt: MEASURED_AT } : o.copy;
    const peek = jest.fn(async () => copy);
    const registry = jest.fn(async () => (o.registry === false ? null : knownDexes(['xyz', 'mkts', 'hyna'], [], [], [])));
    const digest = jest.fn(async () => (o.digest === undefined ? digestOf('active') : o.digest));
    const deps: Hip3TradersAnswerDeps = { views: { peek }, registry, digest, tradersEnabled: () => o.enabled ?? true, now: o.now ?? (() => NOW) };
    return { service: new Hip3TradersAnswerService(deps), peek, registry, digest };
  }
  const okAnswer = (outcome: Awaited<ReturnType<Hip3TradersAnswerService['get']>>) => {
    if (outcome.kind !== 'ok') throw new Error(`no answer: ${outcome.kind}`);
    return hip3TradersSchema.parse(JSON.parse(outcome.answer.json).data);
  };

  it('resolves the DEX before touching anything else: an unknown code never reaches the digest or the scheduler', async () => {
    const { service, peek, digest } = answers();
    expect(await service.get('nope')).toEqual({ kind: 'unknown_dex' });
    expect(peek).not.toHaveBeenCalled();
    expect(digest).not.toHaveBeenCalled();
    expect((await service.get('XYZ')).kind).toBe('ok');
  });

  it('says no_copy without a value, unavailable without a registry', async () => {
    expect(await answers({ copy: null }).service.get('xyz')).toEqual({ kind: 'no_copy' });
    expect(await answers({ registry: false }).service.get('xyz')).toEqual({ kind: 'unavailable' });
  });

  it('answers with the registry`s spelling, the status from the digest, the time of the view and the rows', async () => {
    const data = okAnswer(await answers().service.get('XYZ'));
    expect(data).toMatchObject({ dex: 'xyz', status: 'active', updatedAt: MEASURED_AT });
    expect(data.traders).toMatchObject({ status: 'ok', readAt: MEASURED_AT, reasons: [], source: ['hypedexer'] });
    expect(data.traders.data?.rows).toHaveLength(10);
  });

  it('reads a halted DEX with its own cadence and gives it its ranking', async () => {
    const { service, peek } = answers({ digest: digestOf('halted'), copy: { view: measuredView('hyna'), computedAt: MEASURED_AT } });
    const data = okAnswer(await service.get('xyz'));
    expect(data.status).toBe('halted');
    expect(peek).toHaveBeenCalledWith('xyz', 'halted');
    expect(data.traders.data?.rows[1].zeroAddress).toBe(true);
  });

  it('knows no status without the market snapshot, and still answers', async () => {
    const data = okAnswer(await answers({ digest: null }).service.get('xyz'));
    expect(data.status).toBeNull();
    expect(data.traders.status).toBe('ok');
  });

  it('with the switch off asks the scheduler for nothing and answers 200 with the block unavailable and its reason', async () => {
    const { service, peek } = answers({ enabled: false });
    const data = okAnswer(await service.get('mkts'));
    expect(peek).not.toHaveBeenCalled();
    expect(data).toMatchObject({ dex: 'mkts', updatedAt: null });
    expect(data.traders).toEqual({ status: 'unavailable', readAt: null, source: [], reasons: [HIP3_REASON.TRADERS_OFF], data: null });
  });

  it('holds one serialized answer per copy: the same object while nothing moves, a new one with a newer copy or once it is stale', async () => {
    let clock = NOW;
    let copy = { view: measuredView('xyz'), computedAt: MEASURED_AT };
    const peek = jest.fn(async () => copy);
    const service = new Hip3TradersAnswerService({ views: { peek }, registry: async () => knownDexes(['xyz'], [], [], []), digest: async () => digestOf('active'), tradersEnabled: () => true, now: () => clock });
    const answerOf = async () => {
      const outcome = await service.get('xyz');
      if (outcome.kind !== 'ok') throw new Error('no answer');
      return outcome.answer;
    };
    const first = await answerOf();
    expect(await answerOf()).toBe(first);
    clock = MEASURED_AT + 2 * HOUR;
    expect(await answerOf()).toBe(first);
    clock += 1;
    const stale = await answerOf();
    expect(stale).not.toBe(first);
    expect(stale.etag).not.toBe(first.etag);
    expect(JSON.parse(stale.json).data.traders).toMatchObject({ status: 'stale', reasons: [HIP3_REASON.TRADERS_STALE] });
    copy = { view: measuredView('xyz'), computedAt: clock };
    expect(await answerOf()).not.toBe(stale);
  });

  it('holds at most one answer per DEX of the registry, whatever the codes asked', async () => {
    const { service } = answers({ copy: { view: measuredView('mkts'), computedAt: MEASURED_AT } });
    for (const code of ['xyz', 'XYZ', 'Xyz', 'mkts', 'hyna', 'nope', 'zzz', 'a'.repeat(40)]) await service.get(code);
    const held = (service as unknown as { held: Map<string, unknown> }).held;
    expect([...held.keys()].sort()).toEqual(['hyna', 'mkts', 'xyz']);
  });

  it('serves the measured answer of mkts with its zero address first, flagged', async () => {
    const data = okAnswer(await answers({ copy: { view: measuredView('mkts'), computedAt: MEASURED_AT } }).service.get('mkts'));
    expect(data.traders.data?.rows[0]).toMatchObject({ rank: 1, zeroAddress: true });
  });
});
