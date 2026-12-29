/**
 * The daily cap on the HypeDexer credits of the candles: what a read is counted at, where the day ends, what a Redis
 * that cannot be reached does, and that both pages' candles stop asking the relay once their allowance is spent.
 */
const mockRedis = { counts: new Map<string, number>(), ttls: new Map<string, number>(), down: false };
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: async () => null,
    set: async () => undefined,
    getClient: () => ({
      incrby: async (key: string, by: number) => {
        if (mockRedis.down) throw new Error('Stream isn\'t writeable');
        const total = (mockRedis.counts.get(key) ?? 0) + by;
        mockRedis.counts.set(key, total);
        return total;
      },
      decrby: async (key: string, by: number) => {
        const total = (mockRedis.counts.get(key) ?? 0) - by;
        mockRedis.counts.set(key, total);
        return total;
      },
      expire: async (key: string, seconds: number) => mockRedis.ttls.set(key, seconds),
    }),
  },
}));
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOON = Date.UTC(2026, 11, 28, 12);

describe('the daily cap on candle relay credits', () => {
  let mod: typeof import('../../../src/services/candles/relay-credit-cap');

  beforeEach(() => {
    jest.resetModules();
    mockRedis.counts.clear();
    mockRedis.ttls.clear();
    mockRedis.down = false;
    mod = require('../../../src/services/candles/relay-credit-cap');
  });

  it('counts a read at the most it can be billed: 2 credits and 1 per 10 candles asked', () => {
    // The 14 days of hours, the 90 days of days, and the end of a window of hours.
    expect(mod.candleSnapshotCredits(NOON - 14 * DAY, NOON, HOUR)).toBe(36);
    expect(mod.candleSnapshotCredits(NOON - 90 * DAY, NOON, DAY)).toBe(12);
    expect(mod.candleSnapshotCredits(NOON - 3 * HOUR, NOON, HOUR)).toBe(3);
  });

  it('gives what fits in the day, counts nothing of a refused read, and starts again at midnight UTC', async () => {
    let now = NOON;
    const take = mod.relayCreditCap('k:', 75, () => now);
    expect([await take(36), await take(36), await take(36), await take(3)]).toEqual([true, true, false, true]);
    expect(mockRedis.counts.get('k:2026-12-28')).toBe(75);
    expect(mockRedis.ttls.get('k:2026-12-28')).toBe(2 * 24 * 60 * 60);
    now = NOON + 12 * HOUR;
    expect(await take(36)).toBe(true);
    expect(mockRedis.counts.get('k:2026-12-29')).toBe(36);
  });

  it('gives nothing with a cap of 0, and nothing while Redis cannot be reached: a read not counted is not paid', async () => {
    mockRedis.down = true;
    expect(await mod.relayCreditCap('k:', 0)(3)).toBe(false);
    expect(await mod.relayCreditCap('k:', 75)(36)).toBe(false);
    expect(mockRedis.counts.size).toBe(0);
  });

  it('is 100,000 by default, takes 0, and keeps the default on a value that is not a number', () => {
    const capOf = (value?: string): number[] => {
      jest.resetModules();
      for (const name of ['HIP4_CANDLES_RELAY_CREDITS_PER_DAY', 'SPOT_CANDLES_RELAY_CREDITS_PER_DAY']) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      const hip4 = require('../../../src/constants/hip4') as typeof import('../../../src/constants/hip4');
      const spot = require('../../../src/constants/spot') as typeof import('../../../src/constants/spot');
      return [hip4.HIP4_CANDLES_RELAY_CREDITS_PER_DAY, spot.SPOT_CANDLES_RELAY_CREDITS_PER_DAY];
    };
    try {
      expect(capOf()).toEqual([100_000, 100_000]);
      expect(capOf('0')).toEqual([0, 0]);
      expect(capOf('2500')).toEqual([2_500, 2_500]);
      expect(capOf('1e5')).toEqual([100_000, 100_000]);
      expect(capOf('-1')).toEqual([100_000, 100_000]);
    } finally {
      delete process.env.HIP4_CANDLES_RELAY_CREDITS_PER_DAY;
      delete process.env.SPOT_CANDLES_RELAY_CREDITS_PER_DAY;
    }
  });
});

describe('the candles of a page over their daily cap', () => {
  const relay = jest.fn(async () => [{ t: NOON - HOUR, o: '1', h: '1', l: '1', c: '1', v: '1', n: 1 }]);
  const direct = jest.fn(async () => [{ t: NOON - HOUR, o: '2', h: '2', l: '2', c: '2', v: '2', n: 1 }]);

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    mockRedis.counts.clear();
    mockRedis.down = false;
    jest.spyOn(Date, 'now').mockReturnValue(NOON);
    jest.doMock('../../../src/clients/hypedexer/rest/info/info.client', () => ({
      viaInfoProxy: async <T>(_read: string, proxy: () => Promise<T>, fallback: () => Promise<T>) => proxy().catch(fallback),
      HypeDexerInfoClient: { getInstance: () => ({ candleSnapshot: relay }) },
    }));
    jest.doMock('../../../src/clients/hyperliquid/fast-poll', () => ({ hyperliquidHasRoom: () => true }));
    jest.doMock('../../../src/clients/hyperliquid/outcome/outcome.client', () => ({ HyperliquidOutcomeClient: { getInstance: () => ({ candleSnapshot: direct }) } }));
    jest.doMock('../../../src/clients/hyperliquid/perp/perp.series.client', () => ({ HyperliquidSeriesClient: { getInstance: () => ({ candleSnapshot: direct }) } }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.HIP4_CANDLES_RELAY_CREDITS_PER_DAY;
    delete process.env.SPOT_CANDLES_RELAY_CREDITS_PER_DAY;
  });

  /** One watched read of a coin, from the service the process would build. */
  const readOf = async (candles: import('../../../src/services/candles/watched-candles').WatchedCandles) => {
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await candles.read('@1', true);
    candles.tick();
    await settle();
    await settle();
    return candles.read('@1', true);
  };

  it('HIP-4: past the cap the relay is not asked, Hyperliquid is', async () => {
    process.env.HIP4_CANDLES_RELAY_CREDITS_PER_DAY = '10';
    const { Hip4Candles } = require('../../../src/services/hip4/hip4.candles') as typeof import('../../../src/services/hip4/hip4.candles');
    const { copy } = await readOf(new Hip4Candles());
    expect([relay.mock.calls.length, direct.mock.calls.length, copy?.sources]).toEqual([0, 1, ['hyperliquid']]);
  });

  it('HIP-4: with Redis down the relay is not asked, Hyperliquid is', async () => {
    mockRedis.down = true;
    const { Hip4Candles } = require('../../../src/services/hip4/hip4.candles') as typeof import('../../../src/services/hip4/hip4.candles');
    const { copy } = await readOf(new Hip4Candles());
    expect([relay.mock.calls.length, direct.mock.calls.length, copy?.sources]).toEqual([0, 1, ['hyperliquid']]);
  });

  it('spot: the hours and the days take from one allowance', async () => {
    process.env.SPOT_CANDLES_RELAY_CREDITS_PER_DAY = '40';
    const { createSpotCandles } = require('../../../src/services/spot/token/spot.token.candles') as typeof import('../../../src/services/spot/token/spot.token.candles');
    expect((await readOf(createSpotCandles('1h'))).copy?.sources).toEqual(['hypedexer']);
    // 36 of the 40 credits are spent: the 12 of a window of days do not fit.
    expect((await readOf(createSpotCandles('1d'))).copy?.sources).toEqual(['hyperliquid']);
    expect(mockRedis.counts.get('spot:candles:relay-credits:2026-12-28')).toBe(36);
  });
});
