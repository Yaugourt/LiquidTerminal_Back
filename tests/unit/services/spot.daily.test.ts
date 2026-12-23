/** The daily volumes: the candles accepted, the two sources, and the loop that fills the copy. Fakes only. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));

import { SPOT_DAILY_FALLBACK_PACE_MS, SPOT_DAILY_KEY, SPOT_DAILY_PACE_MS, SPOT_DAILY_RETRY_MS } from '../../../src/constants/spot';
import { spotDailyCopySchema, type SpotDailyCopy } from '../../../src/contracts/spot/copies';
import { ReferenceDeferred } from '../../../src/services/perps/perps.reference.service';
import { spotCandleReader } from '../../../src/services/spot/section/spot.candles';
import { firstKeptDay, lastCompleteDay, mergeDailyPair, pairsDue, parseDayCandles } from '../../../src/services/spot/section/spot.daily';
import { SpotDailyService, type SpotDailyDeps } from '../../../src/services/spot/section/spot.daily.service';
import { DAY, model, NOW } from '../../fixtures/spot/market';

const YESTERDAY = Date.UTC(2026, 2, 9);
const TODAY = YESTERDAY + DAY;
const row = (coin: string, t: number, close = '2', volume = '10') => ({ s: coin, i: '1d', t, o: close, h: close, l: close, c: close, v: volume, n: 1 });

describe('the days read', () => {
  it('ends on the last day that is over, a few minutes after midnight', () => {
    expect(lastCompleteDay(NOW)).toBe(YESTERDAY);
    expect(lastCompleteDay(TODAY + 60_000)).toBe(YESTERDAY - DAY);
    expect(firstKeptDay(NOW)).toBe(YESTERDAY - 59 * DAY);
  });

  it('takes a day as base volume x close', () => {
    expect(parseDayCandles([row('@107', YESTERDAY, '2', '10')], '@107')).toEqual([{ day: YESTERDAY, volume: 20, close: 2 }]);
  });

  it.each([
    ['another market', { s: '@108' }],
    ['another interval', { i: '1h' }],
    ['a time that is not a midnight', { t: YESTERDAY + 3_600_000 }],
    ['a close above the high', { c: '3' }],
    ['a price of 0', { l: '0' }],
    ['no volume', { v: '' }],
  ])('refuses the whole answer on %s', (_name, over) => {
    expect(() => parseDayCandles([row('@107', YESTERDAY), { ...row('@107', YESTERDAY), ...over }], '@107')).toThrow('Invalid daily candle');
  });

  it('refuses an answer that is not a list', () => {
    expect(() => parseDayCandles(null, '@107')).toThrow();
  });

  it('joins a read to what was held, without the day in progress nor what is older than the window', () => {
    const held = { through: YESTERDAY - DAY, readAt: 1, source: 'hypedexer' as const, days: [[firstKeptDay(NOW) - DAY, 1, 1], [YESTERDAY - DAY, 5, 1]] as Array<[number, number, number]> };
    const merged = mergeDailyPair(held, parseDayCandles([row('@1', YESTERDAY - DAY, '1', '7'), row('@1', YESTERDAY), row('@1', TODAY)], '@1'), 'hyperliquid', NOW);
    expect(merged).toEqual({ through: YESTERDAY, readAt: NOW, source: 'hyperliquid', days: [[YESTERDAY - DAY, 7, 1], [YESTERDAY, 20, 2]] });
  });

  it('reads the pairs that convert others first, then the most traded', () => {
    expect(pairsDue(model(), {}, NOW).map((pair) => pair.coin).slice(0, 4)).toEqual(['@230', '@3', '@107', '@142']);
  });
});

describe('the candle read', () => {
  const provider = { candleSnapshot: jest.fn() };
  const hyperliquid = { candleSnapshot: jest.fn() };
  const read = spotCandleReader(() => true, provider, hyperliquid);

  beforeEach(() => jest.clearAllMocks());

  it('reads the relay', async () => {
    provider.candleSnapshot.mockResolvedValue([row('@107', YESTERDAY)]);
    await expect(read('@107', 1, NOW, true)).resolves.toMatchObject({ source: 'hypedexer' });
    expect(provider.candleSnapshot).toHaveBeenCalledWith('@107', '1d', 1, NOW);
    expect(hyperliquid.candleSnapshot).not.toHaveBeenCalled();
  });

  it('takes an empty answer of a pair that traded for a failure, not for a day without trade', async () => {
    provider.candleSnapshot.mockResolvedValue([]);
    hyperliquid.candleSnapshot.mockResolvedValue([row('@107', YESTERDAY)]);
    await expect(read('@107', 1, NOW, true)).resolves.toMatchObject({ source: 'hyperliquid' });
    hyperliquid.candleSnapshot.mockResolvedValue([]);
    await expect(read('@107', 1, NOW, true)).rejects.toThrow('which traded');
  });

  it('takes an answer cut short for a failure too: a pair that traded has a candle of today or of the day before', async () => {
    provider.candleSnapshot.mockResolvedValue([row('@107', YESTERDAY - DAY)]);
    hyperliquid.candleSnapshot.mockResolvedValue([row('@107', TODAY)]);
    await expect(read('@107', 1, NOW, true)).resolves.toMatchObject({ source: 'hyperliquid' });
    await expect(read('@107', 1, NOW, false)).resolves.toMatchObject({ source: 'hypedexer' });
  });

  it('takes an empty answer of a pair without trade', async () => {
    provider.candleSnapshot.mockResolvedValue([]);
    await expect(read('@107', 1, NOW, false)).resolves.toEqual({ candles: [], source: 'hypedexer' });
  });

  it('leaves Hyperliquid alone when the minute has no weight left', async () => {
    provider.candleSnapshot.mockRejectedValue(new Error('down'));
    await expect(spotCandleReader(() => false, provider, hyperliquid)('@107', 1, NOW, true)).rejects.toBeInstanceOf(ReferenceDeferred);
    expect(hyperliquid.candleSnapshot).not.toHaveBeenCalled();
  });
});

describe('the daily loop', () => {
  let now: number;
  let stored: string | null | undefined;
  let asked: string[];
  let sleeps: number[];
  let failing: (coin: string) => Error | null;
  let source: 'hypedexer' | 'hyperliquid';

  const deps = (): SpotDailyDeps => ({
    model: async () => model(),
    candles: async (coin, from) => {
      asked.push(coin);
      const error = failing(coin);
      if (error) throw error;
      return { candles: parseDayCandles(from <= YESTERDAY ? [row(coin, YESTERDAY)] : [], coin), source };
    },
    store: { read: async () => stored, write: async (key, value) => void (key === SPOT_DAILY_KEY && (stored = value)) },
    lock: async (_key, _ttl, run) => (await run(), true),
    now: () => now,
    sleep: async (ms) => void sleeps.push(ms),
  });
  const copy = (): SpotDailyCopy => spotDailyCopySchema.parse(JSON.parse(stored as string));

  beforeEach(() => {
    now = NOW;
    stored = null;
    asked = [];
    sleeps = [];
    failing = () => null;
    source = 'hypedexer';
  });

  it('reads every listed pair once, one every 3 seconds, and marks the day passed', async () => {
    const service = new SpotDailyService(deps());
    await service.tick();
    expect(asked).toHaveLength(8);
    expect(sleeps).toEqual(Array(7).fill(SPOT_DAILY_PACE_MS));
    expect(copy().passedDay).toBe(YESTERDAY);
    expect(Object.keys(copy().pairs)).toHaveLength(8);

    await service.tick();
    expect(asked).toHaveLength(8);
  });

  it('slows down while Hyperliquid answers instead of the relay', async () => {
    source = 'hyperliquid';
    await new SpotDailyService(deps()).tick();
    expect(sleeps).toEqual(Array(7).fill(SPOT_DAILY_FALLBACK_PACE_MS));
  });

  it('keeps a failed pair out and asks it again an hour later', async () => {
    failing = (coin) => (coin === '@107' ? new Error('down') : null);
    const service = new SpotDailyService(deps());
    await service.tick();
    expect(copy().pairs['@107']).toBeUndefined();
    expect(copy().passedDay).toBe(YESTERDAY);

    now += 60_000;
    await service.tick();
    expect(asked).toHaveLength(8);

    now += SPOT_DAILY_RETRY_MS;
    failing = () => null;
    await service.tick();
    expect(asked.slice(8)).toEqual(['@107']);
    expect(copy().pairs['@107'].days).toHaveLength(1);
  });

  it('stops a pass without marking it when there is no weight for the fallback', async () => {
    failing = (coin) => (coin === '@107' ? new ReferenceDeferred() : null);
    await new SpotDailyService(deps()).tick();
    expect(copy().passedDay).toBeNull();
    expect(Object.keys(copy().pairs)).toEqual(['@230', '@3']);
  });

  it('writes nothing when Redis cannot be read', async () => {
    stored = undefined;
    await new SpotDailyService(deps()).tick();
    expect(asked).toEqual([]);
    expect(stored).toBeUndefined();
  });
});
