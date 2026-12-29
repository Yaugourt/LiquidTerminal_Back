import { HIP4_CALIBRATION_KEY, HIP4_CALIBRATION_TRIES } from '../../../src/constants/hip4.calibration';
import { HIP4_CALIBRATION_REASON, hip4CalibrationSchema, type Hip4Calibration } from '../../../src/contracts/hip4/calibration';
import type { Hip4SettledRow } from '../../../src/contracts/hip4/settled';
import { markOf, readOdds, sortOutcomes, type Hip4CalibrationStore } from '../../../src/services/hip4/hip4.calibration';
import { Hip4CalibrationService, type Hip4CalibrationDeps } from '../../../src/services/hip4/hip4.calibration.service';
import { resultOf } from '../../../src/services/hip4/hip4.settled-book';
import type { Hip4SettledView } from '../../../src/services/hip4/hip4.settled';
import { Hip4SettledReader } from '../../../src/services/hip4/hip4.settled.reader';
import { hip4CalibrationEnabled } from '../../../src/services/hip4/hip4.switches';

process.env.HL_INDEXER_API_KEY = 'test-key';
jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockRedis = jest.fn();
jest.mock('../../../src/core/redis.service', () => ({ redisService: { get: async () => null, set: async () => undefined, subscribe: async () => undefined, isHealthy: () => true, getClient: () => mockRedis() } }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 29, 12);
const CLOSE = Date.UTC(2026, 11, 28, 6);
const MARK = CLOSE - HOUR;

const result = (outcomeId: number, over: Partial<Hip4SettledRow> = {}): Hip4SettledRow => ({
  outcomeId,
  market: { kind: 'outcome', id: outcomeId },
  title: null,
  outcomeName: null,
  category: 'recurring',
  deployer: 'protocol',
  result: resultOf(1),
  detail: 'none',
  settlementPrice: null,
  closesAt: CLOSE,
  closesKey: 'expiry',
  settledAt: CLOSE + 20_000,
  settledAtSource: 'provider',
  uncertaintyMs: 0,
  delayMs: 20_000,
  before: null,
  ...over,
});
/** A row of `/hip4/fills` as the provider gives it. */
const fill = (outcomeId: number, time: number, px: number, over: Record<string, unknown> = {}) => ({ user: '0xabc', coin: `#${outcomeId * 10}`, side: 'B', dir: 'Buy', px, sz: 10, time_ms: time, tid: time, fee: 0, feeToken: 'USDC', ...over });

interface World {
  service: Hip4CalibrationService;
  store: Map<string, string>;
  asked: Array<{ outcome_id: number; start: string; end: string; limit: number }>;
  clock: { now: number };
  deps: Hip4CalibrationDeps;
  kept: () => Hip4CalibrationStore;
  read: () => Promise<Hip4Calibration>;
}
function world(rows: Hip4SettledRow[], over: Partial<Hip4CalibrationDeps> = {}): World {
  const clock = { now: NOW };
  const store = new Map<string, string>();
  const asked: World['asked'] = [];
  const deps: Hip4CalibrationDeps = {
    storage: { load: async (key) => store.get(key) ?? null, save: async (key, value) => void store.set(key, value) },
    fills: async (params) => {
      asked.push(params);
      return [fill(params.outcome_id, Date.parse(params.end) - 60_000, 0.7)];
    },
    results: async () => ({ rows }) as unknown as Hip4SettledView,
    lock: async (_key, _ttl, run) => {
      await run();
      return true;
    },
    enabled: () => true,
    now: () => clock.now,
    ...over,
  };
  const service = new Hip4CalibrationService(deps);
  const kept = () => JSON.parse(store.get(HIP4_CALIBRATION_KEY)!) as Hip4CalibrationStore;
  const read = async () => {
    clock.now += 31_000;
    return hip4CalibrationSchema.parse(JSON.parse((await service.answer()).json).data);
  };
  return { service, store, asked, clock, deps, kept, read };
}

describe('the switch', () => {
  const realFetch = global.fetch;
  const upstream = jest.fn();
  beforeAll(() => {
    global.fetch = upstream as unknown as typeof fetch;
  });
  afterAll(() => {
    global.fetch = realFetch;
    delete process.env.HIP4_CALIBRATION_ENABLED;
  });

  it.each([undefined, 'false', '1', '', 'yes'])('is off with %p: nothing is started, asked or read', async (value) => {
    if (value === undefined) delete process.env.HIP4_CALIBRATION_ENABLED;
    else process.env.HIP4_CALIBRATION_ENABLED = value;
    expect(hip4CalibrationEnabled()).toBe(false);
    const timer = jest.spyOn(global, 'setInterval');
    const service = new Hip4CalibrationService();
    service.startPolling();
    await service.step();
    const answer = hip4CalibrationSchema.parse(JSON.parse((await service.answer()).json).data);
    expect(answer.block.reasons).toEqual([HIP4_CALIBRATION_REASON.OFF]);
    expect(answer.block.reasons[0].endsWith('_OFF')).toBe(true);
    expect(timer).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
    expect(mockRedis).not.toHaveBeenCalled();
    timer.mockRestore();
  });

  it('needs the section on too', () => {
    process.env.HIP4_CALIBRATION_ENABLED = 'true';
    expect(hip4CalibrationEnabled()).toBe(true);
    process.env.HIP4_ENABLED = 'false';
    expect(hip4CalibrationEnabled()).toBe(false);
    delete process.env.HIP4_ENABLED;
  });

  it('on, asks the route of the fills with the key, the window and ten rows', async () => {
    process.env.HIP4_CALIBRATION_ENABLED = 'true';
    const store = new Map<string, string>();
    mockRedis.mockReturnValue({
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      },
      eval: async () => 1,
    });
    const results = jest.spyOn(Hip4SettledReader.getInstance(), 'get').mockResolvedValue({ rows: [result(5)] } as unknown as Hip4SettledView);
    upstream.mockResolvedValue(new Response(JSON.stringify({ success: true, data: [fill(5, MARK - 60_000, 0.4)] }), { status: 200 }));
    await new Hip4CalibrationService().step();
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, options] = upstream.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toContain('/hip4/fills?outcome_id=5&start=2026-12-28T04%3A00%3A00.000Z&end=2026-12-28T05%3A00%3A00.000Z&limit=10');
    expect(options.headers['X-API-Key']).toBe('test-key');
    expect(JSON.parse(store.get(HIP4_CALIBRATION_KEY)!).seen['5']).toMatchObject({ p: 0.4, w: 1 });
    results.mockRestore();
  });
});

describe('who is read', () => {
  it('leaves out, before anything is paid, what a read cannot answer', () => {
    const { askable, skipped } = sortOutcomes([
      result(1, { closesAt: CLOSE - HOUR, settledAt: CLOSE - HOUR }),
      result(2),
      result(3, { result: resultOf(0.5) }),
      result(4, { closesAt: null }),
      result(5, { settledAt: MARK - 1 }),
      result(6, { settledAtSource: 'detected', settledAt: CLOSE, uncertaintyMs: 2 * HOUR }),
    ]);
    expect(askable.map((row) => row.outcomeId)).toEqual([2, 1]);
    expect(skipped).toEqual({ fraction: 1, noClosingTime: 1, settledBefore: 2 });
  });
});

describe('the odds of an answer', () => {
  const mark = MARK;

  it('takes the last trade of a short answer in any order, the second side turned over, conversions left out', () => {
    const rows = [fill(5, mark - 50_000, 0.2), fill(5, mark - 1_000, 0.5, { dir: 'Merge Outcome' }), fill(5, mark - 10_000, 0.1, { coin: '#51' }), fill(5, mark - 40_000, 0.3)];
    expect(readOdds(rows, 5, mark)).toEqual({ kind: 'odds', p: 0.9 });
  });

  it('weighs the trades of the last instant by their size', () => {
    expect(readOdds([fill(5, mark - 1, 0.6, { sz: 30 }), fill(5, mark - 1, 0.8, { sz: 10 })], 5, mark)).toEqual({ kind: 'odds', p: 0.65 });
  });

  it('says no trade when the window holds none', () => {
    expect(readOdds([], 5, mark)).toEqual({ kind: 'no_trade' });
    expect(readOdds([fill(5, mark - 1, 0.5, { dir: 'Split Outcome' })], 5, mark)).toEqual({ kind: 'no_trade' });
  });

  it('takes a full page newest first, and refuses one whose order does not prove the last trade', () => {
    const page = Array.from({ length: 10 }, (_, i) => fill(5, mark - 1_000 * (i + 1), i === 0 ? 0.8 : 0.2));
    expect(readOdds(page, 5, mark)).toEqual({ kind: 'odds', p: 0.8 });
    expect(readOdds([...page].reverse(), 5, mark).kind).toBe('refused');
    expect(readOdds(page.map(() => fill(5, mark - 1_000, 0.5)), 5, mark).kind).toBe('refused');
  });

  it('refuses a row of another outcome, outside the window, past the page, unreadable, or no list', () => {
    expect(readOdds([fill(6, mark - 1, 0.5)], 5, mark).kind).toBe('refused');
    expect(readOdds([fill(5, mark + 1, 0.5)], 5, mark).kind).toBe('refused');
    expect(readOdds([fill(5, mark - HOUR - 1, 0.5)], 5, mark).kind).toBe('refused');
    expect(readOdds(Array.from({ length: 11 }, (_, i) => fill(5, mark - i, 0.5)), 5, mark).kind).toBe('refused');
    expect(readOdds([{ coin: '#50' }], 5, mark).kind).toBe('refused');
    expect(readOdds({ data: [] }, 5, mark).kind).toBe('refused');
  });
});

describe('the paid read', () => {
  it('asks each outcome once, ever, and a restart asks none again', async () => {
    const w = world([result(1), result(2, { result: resultOf(0) })]);
    await w.service.step();
    expect(w.asked.map((params) => params.outcome_id)).toEqual([2, 1]);
    expect(w.asked[0]).toEqual({ outcome_id: 2, start: new Date(MARK - HOUR).toISOString(), end: new Date(MARK).toISOString(), limit: 10 });
    await w.service.step();
    await new Hip4CalibrationService(w.deps).step();
    expect(w.asked).toHaveLength(2);
    const { block } = await w.read();
    expect(block.status).toBe('ok');
    expect(block.data?.questions).toBe(2);
    expect(block.data?.buckets[7]).toEqual({ from: 0.7, to: 0.8, questions: 2, cameTrue: 1, meanOdds: 0.7 });
    expect(markOf(CLOSE)).toBe(MARK);
  });

  it('asks ten outcomes a tick and says the rest is still to come', async () => {
    const w = world(Array.from({ length: 25 }, (_, i) => result(i + 1)));
    await w.service.step();
    expect(w.asked).toHaveLength(10);
    const { block } = await w.read();
    expect(block.status).toBe('partial');
    expect(block.reasons).toEqual([HIP4_CALIBRATION_REASON.FILLING]);
    expect(block.data?.pending).toBe(15);
  });

  it('writes the try before the call, and makes none when it cannot be written', async () => {
    let written: Hip4CalibrationStore | null = null;
    const w = world([result(1)]);
    const fills = w.deps.fills;
    w.deps.fills = async (params) => {
      written = w.kept();
      return fills(params);
    };
    await w.service.step();
    expect(written).toMatchObject({ attempts: { '1': 1 }, tries: { calls: 1, failedAt: NOW } });

    const asked = jest.fn();
    const stuck = world([result(1)], {
      fills: asked,
      storage: {
        load: async () => null,
        save: async () => {
          throw new Error('Redis is away');
        },
      },
    });
    await stuck.service.step();
    expect(asked).not.toHaveBeenCalled();
    const blind = world([result(1)], {
      fills: asked,
      storage: {
        load: async () => {
          throw new Error('Redis is away');
        },
        save: async () => undefined,
      },
    });
    await blind.service.step();
    expect(asked).not.toHaveBeenCalled();
  });

  it('waits after a failed call, and gives an outcome up after three', async () => {
    const asked = jest.fn(async () => {
      throw new Error('down');
    });
    const w = world([result(1)], { fills: asked });
    await w.service.step();
    await w.service.step();
    expect(asked).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 6; i++) {
      w.clock.now += HIP4_CALIBRATION_TRIES.retryMs;
      await w.service.step();
    }
    expect(asked).toHaveBeenCalledTimes(3);
    expect(w.kept().seen['1']).toMatchObject({ p: null, why: 'unread' });
  });

  it('has a most of calls a UTC day', async () => {
    const w = world([result(1), result(2), result(3)]);
    w.store.set(HIP4_CALIBRATION_KEY, JSON.stringify({ tries: { day: '2026-12-29', calls: HIP4_CALIBRATION_TRIES.perDay - 1, failedAt: null } }));
    await w.service.step();
    await w.service.step();
    expect(w.asked).toHaveLength(1);
    w.clock.now += 24 * HOUR;
    await w.service.step();
    expect(w.asked).toHaveLength(3);
  });

  it('stops for good after five refused answers in a row', async () => {
    const asked = jest.fn(async () => [fill(999, MARK - 1, 0.5)]);
    const w = world(Array.from({ length: 8 }, (_, i) => result(i + 1)), { fills: asked });
    await w.service.step();
    w.clock.now += 24 * HOUR;
    await w.service.step();
    expect(asked).toHaveBeenCalledTimes(5);
    const { block } = await w.read();
    expect(block.status).toBe('partial');
    expect(block.reasons).toEqual([HIP4_CALIBRATION_REASON.UNREADABLE]);
    expect(block.data?.left.unread).toBe(5);
    expect(block.data?.questions).toBe(0);
  });

  it('stops for good when thirty outcomes are empty and none gave odds', async () => {
    const asked = jest.fn(async () => []);
    const w = world(Array.from({ length: 50 }, (_, i) => result(i + 1)), { fills: asked });
    for (let i = 0; i < 5; i++) await w.service.step();
    expect(asked).toHaveBeenCalledTimes(30);
    expect(w.kept().stopped).toBe(true);
  });

  it('a visit never asks', async () => {
    const w = world([result(1)]);
    const { block } = await w.read();
    expect(block.reasons).toEqual([HIP4_CALIBRATION_REASON.WAITING]);
    expect(w.asked).toHaveLength(0);
  });
});
