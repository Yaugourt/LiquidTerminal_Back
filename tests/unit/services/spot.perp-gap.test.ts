import { PERP_GAP_HOURS, PERP_GAP_SPOT_COPY_KEY } from '../../../src/constants/spot.perp-gap';
import type { PriceSeries } from '../../../src/contracts/perps/series';
import { PERP_GAP_REASON, spotPerpGapSchema, type SpotPerpGap } from '../../../src/contracts/spot/perp-gap';
import { CandlesDeferred } from '../../../src/services/candles/background-candles';
import { spotCoins } from '../../../src/services/spot/perp-gap/spot.perp-gap';
import { PerpGapService, type PerpGapDeps } from '../../../src/services/spot/perp-gap/spot.perp-gap.service';

jest.mock('../../../src/utils/logDeduplicator', () => ({ logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
jest.mock('../../../src/core/prisma.historical.service', () => ({ prismaHistorical: {}, prismaHistoricalPages: {}, prismaHistoricalAggregate: {} }));
jest.mock('../../../src/core/prisma.service', () => ({ prisma: {} }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 29, 10, 7);
const IDS = ['HYPE', 'BTC', 'ETH', 'SOL'];
const SPOT_COPY = JSON.stringify([
  {
    tokens: [{ name: 'USDC', index: 0 }, { name: 'HYPE', index: 150 }, { name: 'UBTC', index: 197 }, { name: 'UETH', index: 221 }, { name: 'USOL', index: 254 }, { name: 'OTHER', index: 9 }],
    universe: [{ name: '@107', tokens: [150, 0] }, { name: '@142', tokens: [197, 0] }, { name: '@151', tokens: [221, 0] }, { name: '@156', tokens: [254, 0] }, { name: '@200', tokens: [197, 9] }],
  },
  [],
]);

/** The perp lines at `now`: 168 closed hours at 100. */
const lines = (now: number, ids: string[] = IDS): Record<string, PriceSeries> => {
  const t0 = Math.floor(now / HOUR) * HOUR - 168 * HOUR;
  return Object.fromEntries(ids.map((id) => [id, { t0, readAt: now, open: 100, c: Array<number>(168).fill(100) }]));
};

function world(over: Partial<PerpGapDeps> = {}) {
  const clock = { now: START };
  const store = new Map<string, string>([[PERP_GAP_SPOT_COPY_KEY, SPOT_COPY]]);
  const calls: [string, number, number][] = [];
  const deps: PerpGapDeps = {
    storage: { load: async (key) => store.get(key) ?? null, save: async (key, value) => void store.set(key, value) },
    candles: async (coin, from, to) => {
      calls.push([coin, from, to]);
      const rows = [];
      // Spot 5 basis points under the perp.
      for (let t = Math.ceil(from / HOUR) * HOUR; t <= to; t += HOUR) rows.push({ t, c: '99.95', v: '1' });
      return rows;
    },
    perpLines: async () => lines(clock.now),
    lock: async (_key, _ttl, run) => {
      await run();
      return true;
    },
    enabled: () => true,
    now: () => clock.now,
    ...over,
  };
  const service = new PerpGapService(deps);
  const read = async (): Promise<SpotPerpGap> => spotPerpGapSchema.parse(JSON.parse((await service.answer()).json).data);
  const run = async (ms: number) => {
    for (const end = clock.now + ms; clock.now < end; clock.now += 5 * 60_000) await service.step();
  };
  return { service, store, calls, clock, deps, read, run };
}

describe('the switch', () => {
  const name = 'SPOT_PERP_GAP_ENABLED';
  afterEach(() => delete process.env[name]);

  it.each([undefined, 'false', '1', ''])('is off with %j: no timer, no read of anything, and an answer that says so', async (value) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    const timers = jest.spyOn(global, 'setInterval');
    const service = new PerpGapService();
    service.startPolling();
    await service.step();
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();
    const answer = spotPerpGapSchema.parse(JSON.parse((await service.answer()).json).data);
    expect(answer.block).toMatchObject({ status: 'unavailable', reasons: [PERP_GAP_REASON.OFF], data: null });
  });
});

describe('the pairs', () => {
  it('are found by token name against USDC', () => {
    expect(spotCoins(SPOT_COPY)).toEqual({ HYPE: '@107', BTC: '@142', ETH: '@151', SOL: '@156' });
    expect(spotCoins(null)).toEqual({});
  });
});

describe('the reads', () => {
  it('is 7 days once a pair, then one read a pair each closed hour', async () => {
    const w = world();
    await w.run(30 * 60_000);
    expect(w.calls.map(([coin]) => coin)).toEqual(['@107', '@142', '@151', '@156']);
    const until = Date.UTC(2026, 11, 29, 10);
    for (const [, from, to] of w.calls) expect([from, to]).toEqual([until - PERP_GAP_HOURS * HOUR, until - 1]);
    await w.run(DAY);
    expect(w.calls).toHaveLength(4 + 4 * 24);
    // Each of them asks two hours: the last one again, and the new one.
    for (const [, from, to] of w.calls.slice(4)) expect(to - from).toBe(2 * HOUR - 1);
  });

  it('is not started again by a restart', async () => {
    const w = world();
    await w.run(30 * 60_000);
    await new PerpGapService(w.deps).step();
    expect(w.calls).toHaveLength(4);
  });

  it('reads the other pairs when the first one always fails, and asks it again after its wait', async () => {
    let failures = 0;
    const w = world();
    const good = w.deps.candles;
    w.deps.candles = async (coin, from, to) => {
      if (coin !== '@107') return good(coin, from, to);
      failures += 1;
      throw new Error('500');
    };
    await w.service.step();
    expect(failures).toBe(1);
    expect(w.calls.map(([coin]) => coin)).toEqual(['@142', '@151', '@156']);
    await w.run(10 * 60_000);
    expect(failures).toBe(1);
    await w.run(DAY);
    // Every 15 min at most for the failing pair; the three others keep their hourly read.
    expect(failures).toBeGreaterThan(20);
    expect(failures).toBeLessThanOrEqual(4 * 25);
    expect(w.calls).toHaveLength(3 + 3 * 24);
    expect((await w.read()).block).toMatchObject({ status: 'partial', reasons: [PERP_GAP_REASON.PAIR_MISSING] });
  });

  it('counts nothing while the minute has no room, and reads at the next look', async () => {
    const w = world();
    const good = w.deps.candles;
    let room = false;
    w.deps.candles = async (coin, from, to) => {
      if (!room) throw new CandlesDeferred();
      return good(coin, from, to);
    };
    await w.run(HOUR);
    room = true;
    await w.service.step();
    expect(w.calls).toHaveLength(4);
  });

  it('is nothing when the record cannot be written or read', async () => {
    for (const storage of [
      { load: async (key: string) => (key === PERP_GAP_SPOT_COPY_KEY ? SPOT_COPY : null), save: async () => Promise.reject(new Error('Redis is away')) },
      { load: async () => Promise.reject(new Error('Redis is away')), save: async () => undefined },
    ]) {
      const w = world({ storage });
      await w.run(DAY);
      expect(w.calls).toHaveLength(0);
    }
  });

  it('asks no spot candle for a pair with no perp line, or with no line at all', async () => {
    const none = world({ perpLines: async () => null });
    await none.run(HOUR);
    expect(none.calls).toHaveLength(0);
    const one = world();
    one.deps.perpLines = async () => lines(one.clock.now, ['BTC']);
    await one.run(30 * 60_000);
    expect(one.calls.map(([coin]) => coin)).toEqual(['@142']);
    expect((await one.read()).block).toMatchObject({ status: 'partial', reasons: [PERP_GAP_REASON.PAIR_MISSING] });
  });

  it('is never started by a visitor', async () => {
    const w = world();
    expect((await w.read()).block.reasons).toEqual([PERP_GAP_REASON.NOT_READ]);
    expect(w.calls).toHaveLength(0);
  });
});

describe('the answer', () => {
  it('holds both closes of each hour, seven days at most, and grows old without a read', async () => {
    const w = world();
    await w.run(30 * 60_000);
    const { block } = await w.read();
    expect(block.status).toBe('ok');
    expect(block.data?.pairs.map((pair) => [pair.id, pair.token])).toEqual([['HYPE', 'HYPE'], ['BTC', 'UBTC'], ['ETH', 'UETH'], ['SOL', 'USOL']]);
    const [pair] = block.data!.pairs;
    expect(pair.spot).toHaveLength(PERP_GAP_HOURS);
    expect([pair.spot.at(-1), pair.perp.at(-1)]).toEqual([99.95, 100]);
    expect(block.readAt).toBe(Date.UTC(2026, 11, 29, 10));
    w.clock.now += 5 * HOUR;
    expect((await w.read()).block).toMatchObject({ status: 'stale', reasons: [PERP_GAP_REASON.STALE] });
  });
});
