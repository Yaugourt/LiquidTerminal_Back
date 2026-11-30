/**
 * The HIP-3 universe read:
 * - one tour of the data API a minute, counted from the attempt (a failing provider is not asked every 5 s);
 * - only the DEX with a live market are read, the one live market of a halted DEX by itself;
 * - between two tours a new Hyperliquid frame is published, without any provider call;
 * - a tour another instance ended less than 45 s ago is taken instead of made again;
 * - a failed read keeps the DEX's last reference; a gap over 1 % between the sources is logged;
 * - HIP3_UNIVERSE_ENABLED=false: nothing starts, and there is no copy to serve.
 */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const store = new Map<string, string>();
jest.mock('../../../src/core/redis.service', () => ({
  redisService: {
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
  },
}));

const getSnapshots = jest.fn();
jest.mock('../../../src/clients/hypedexer/rest/hip3/hip3.client', () => ({
  HypeDexerHip3Client: { getInstance: () => ({ getSnapshots }) },
}));

let frame: { byDex: Map<string, Array<Record<string, string | null>>>; at: number } | null = null;
const stream = { start: jest.fn(), stop: jest.fn(), getLatest: jest.fn(() => frame) };
jest.mock('../../../src/clients/hyperliquid/websocket/all-dexs-ctx.ws.client', () => ({
  HyperliquidAllDexsCtxWSClient: { getInstance: () => stream },
}));

const metasGet = jest.fn();
jest.mock('../../../src/services/perp/perp-metas', () => ({ perpMetasSnapshot: { get: () => metasGet() } }));

import { logDeduplicator } from '../../../src/utils/logDeduplicator';
import { redisService } from '../../../src/core/redis.service';
import {
  HIP3_READ_EVERY_MS,
  HIP3_UNIVERSE_KEY,
  Hip3UniverseService,
  Hip3UniverseSnapshot,
} from '../../../src/services/hip3/hip3-universe.service';

const METAS = [
  { universe: [{ name: 'BTC' }] },
  { universe: [{ name: 'io:A', maxLeverage: 10 }, { name: 'io:B', maxLeverage: 5 }] },
  { universe: [{ name: 'mkts:X' }, ...Array.from({ length: 23 }, (_, i) => ({ name: `mkts:H${i}`, isDelisted: true }))] },
  { universe: [{ name: 'flx:Z', isDelisted: true }] },
];
const providerRow = (coin: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  dex_id: coin.split(':')[0], coin, current_mark_price: 100, current_oracle_price: 100, current_funding_rate: 0.00001,
  open_interest: 10_000, volume_24h: 2_000_000, fees_24h: 100, trades_24h: 50, total_volume_cumulative: 9, total_fees_cumulative: 1,
  is_halted: false, last_update: '2026-11-30T14:43:54.779000', ...over,
});
const liveCtx = (over: Record<string, string | null> = {}): Record<string, string | null> => ({
  markPx: '100', oraclePx: '100', midPx: '100', funding: '0.00001', openInterest: '10000', dayNtlVlm: '2000000', prevDayPx: '98', ...over,
});
const setFrame = (at: number, ioA: Record<string, string | null> = liveCtx()): void => {
  frame = {
    at,
    byDex: new Map([
      ['', [liveCtx()]],
      ['io', [ioA, liveCtx()]],
      ['mkts', Array.from({ length: 24 }, () => liveCtx())],
      ['flx', [liveCtx({ openInterest: '0' })]],
    ]),
  };
};

const T0 = Date.UTC(2026, 10, 30, 15, 0, 0);
const fresh = (): Hip3UniverseService => new (Hip3UniverseService as unknown as { new (): Hip3UniverseService })();
const stored = (): Hip3UniverseSnapshot => JSON.parse(store.get(HIP3_UNIVERSE_KEY) as string) as Hip3UniverseSnapshot;

describe('Hip3UniverseService', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(T0);
    store.clear();
    frame = null;
    jest.clearAllMocks();
    metasGet.mockResolvedValue(METAS);
    getSnapshots.mockImplementation(async (p: { dex_id?: string; coin?: string }) =>
      p.dex_id === 'io' ? [providerRow('io:A'), providerRow('io:B', { is_halted: true })] : [providerRow(p.coin as string)]
    );
    delete process.env.HIP3_UNIVERSE_ENABLED;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('reads the DEX with a live market, the one live market of a halted DEX by itself, and nothing else', async () => {
    const service = fresh();
    setFrame(T0 - 5_000);
    await service.tick(T0);

    expect(getSnapshots.mock.calls.map((c) => c[0])).toEqual([{ dex_id: 'io' }, { coin: 'mkts:X' }]);
    const universe = (await service.getUniverse()) as Hip3UniverseSnapshot;
    expect(universe.readAt).toBe(T0);
    expect(universe.liveAt).toBe(T0 - 5_000);
    expect(universe.markets).toHaveLength(27);
    expect(universe.dexes).toEqual([
      { dex: 'io', markets: 2, live: 2, read: 'dex' },
      { dex: 'mkts', markets: 24, live: 1, read: 'coins' },
      { dex: 'flx', markets: 1, live: 0, read: 'none' },
    ]);
    const byCoin = new Map(universe.markets.map((m) => [m.coin, m]));
    expect(byCoin.get('io:A')).toMatchObject({ isHalted: false, maxLeverage: 10 });
    expect(byCoin.get('io:A')?.reference).toMatchObject({ markPx: 100, fees24hUsd: 100, trades24h: 50, readAt: T0 });
    expect(byCoin.get('io:A')?.live).toMatchObject({ prevDayPx: 98, openInterest: 10_000 });
    expect(byCoin.get('io:B')?.isHalted).toBe(true); // the data API's flag
    expect(byCoin.get('mkts:H3')).toMatchObject({ isHalted: true, reference: null }); // never read: Hyperliquid's flag
    expect(byCoin.get('flx:Z')).toMatchObject({ isHalted: true, reference: null });
    expect(stored().readAt).toBe(T0);
  });

  it('makes one tour a minute and publishes a new frame in between without a provider call', async () => {
    const service = fresh();
    setFrame(T0 - 5_000);
    await service.tick(T0);
    expect(getSnapshots).toHaveBeenCalledTimes(2);

    await service.tick(T0 + 5_000); // nothing new
    expect(redisService.set).toHaveBeenCalledTimes(1);

    setFrame(T0 + 25_000, liveCtx({ markPx: '104' }));
    await service.tick(T0 + 30_000);
    expect(getSnapshots).toHaveBeenCalledTimes(2);
    const universe = (await service.getUniverse()) as Hip3UniverseSnapshot;
    expect(universe.liveAt).toBe(T0 + 25_000);
    expect(universe.markets[0].live?.markPx).toBe(104);
    expect(universe.markets[0].reference?.markPx).toBe(100); // the reference only moves with a tour
    expect(universe.readAt).toBe(T0);

    await service.tick(T0 + HIP3_READ_EVERY_MS - 1);
    expect(getSnapshots).toHaveBeenCalledTimes(2);
    jest.setSystemTime(T0 + HIP3_READ_EVERY_MS);
    await service.tick(T0 + HIP3_READ_EVERY_MS);
    expect(getSnapshots).toHaveBeenCalledTimes(4);
    expect(((await service.getUniverse()) as Hip3UniverseSnapshot).readAt).toBe(T0 + HIP3_READ_EVERY_MS);
  });

  it('asks a failing provider once a minute and keeps the last reference meanwhile', async () => {
    const service = fresh();
    await service.tick(T0);
    getSnapshots.mockRejectedValue(new Error('upstream 502'));

    jest.setSystemTime(T0 + 60_000);
    await service.tick(T0 + 60_000);
    await service.tick(T0 + 65_000);
    await service.tick(T0 + 70_000);
    expect(getSnapshots).toHaveBeenCalledTimes(4); // the first tour, then one failed tour of two reads
    const universe = (await service.getUniverse()) as Hip3UniverseSnapshot;
    expect(universe.readAt).toBe(T0);
    expect(universe.markets[0].reference?.readAt).toBe(T0);
    expect(logDeduplicator.error).toHaveBeenCalledWith(expect.stringContaining('every provider read of the tour failed'), expect.anything());
  });

  it('keeps the last reference of the DEX whose read failed and renews the others', async () => {
    const service = fresh();
    await service.tick(T0);
    getSnapshots.mockImplementation(async (p: { dex_id?: string; coin?: string }) => {
      if (p.dex_id === 'io') throw new Error('timeout');
      return [providerRow(p.coin as string, { current_mark_price: 7 })];
    });
    jest.setSystemTime(T0 + 60_000);
    await service.tick(T0 + 60_000);

    const byCoin = new Map(((await service.getUniverse()) as Hip3UniverseSnapshot).markets.map((m) => [m.coin, m]));
    expect(byCoin.get('io:A')?.reference).toMatchObject({ markPx: 100, readAt: T0 });
    expect(byCoin.get('mkts:X')?.reference).toMatchObject({ markPx: 7, readAt: T0 + 60_000 });
  });

  it('stops serving a reference read more than ten minutes ago', async () => {
    const service = fresh();
    await service.tick(T0);
    getSnapshots.mockRejectedValue(new Error('down'));
    for (let minute = 1; minute <= 11; minute++) {
      jest.setSystemTime(T0 + minute * 60_000);
      await service.tick(T0 + minute * 60_000);
    }
    const universe = (await service.getUniverse()) as Hip3UniverseSnapshot;
    expect(universe.markets.every((m) => m.reference === null)).toBe(true);
    expect(universe.markets.find((m) => m.coin === 'io:B')?.isHalted).toBe(false); // back to Hyperliquid's flag
  });

  it('takes the tour another instance ended less than 45 s ago instead of reading again', async () => {
    const first = fresh();
    setFrame(T0 - 1_000);
    await first.tick(T0);
    expect(getSnapshots).toHaveBeenCalledTimes(2);

    const second = fresh();
    jest.setSystemTime(T0 + 20_000);
    await second.tick(T0 + 20_000);
    expect(getSnapshots).toHaveBeenCalledTimes(2);
    const universe = (await second.getUniverse()) as Hip3UniverseSnapshot;
    expect(universe.readAt).toBe(T0);
    expect(universe.markets[0].reference?.markPx).toBe(100);

    // A minute later the other instance has not read again: this one does.
    jest.setSystemTime(T0 + 80_000);
    await second.tick(T0 + 80_000);
    expect(getSnapshots).toHaveBeenCalledTimes(4);
    expect(((await second.getUniverse()) as Hip3UniverseSnapshot).readAt).toBe(T0 + 80_000);
  });

  it('starts from a stored copy that is too old to stand for a tour, and reads', async () => {
    const first = fresh();
    await first.tick(T0);
    const second = fresh();
    getSnapshots.mockRejectedValue(new Error('down'));
    jest.setSystemTime(T0 + 120_000);
    await second.tick(T0 + 120_000);
    expect(getSnapshots).toHaveBeenCalledTimes(4);
    const universe = (await second.getUniverse()) as Hip3UniverseSnapshot;
    expect(universe.markets[0].reference).toMatchObject({ markPx: 100, readAt: T0 });
  });

  it('logs the two sources when their sums are more than 1 % apart, and keeps the comparison in the copy', async () => {
    const service = fresh();
    setFrame(T0 - 2_000, liveCtx({ openInterest: '12000' })); // io:A: $1.0M at the data API, $1.2M live
    await service.tick(T0);
    const universe = (await service.getUniverse()) as Hip3UniverseSnapshot;
    expect(universe.comparison?.markets).toBe(2); // io:A and mkts:X; io:B is halted
    expect(universe.comparison?.over.map((gap) => [gap.scope, gap.field])).toEqual([
      ['all', 'openInterestUsd'],
      ['io', 'openInterestUsd'],
    ]);
    expect(logDeduplicator.warn).toHaveBeenCalledWith(
      'HIP-3 universe: the data API and Hyperliquid are more than 1 % apart',
      expect.objectContaining({ markets: 2 })
    );
  });

  it('does not compare a tour with a frame that stopped coming', async () => {
    const service = fresh();
    setFrame(T0 - 200_000, liveCtx({ openInterest: '12000' }));
    await service.tick(T0);
    expect(((await service.getUniverse()) as Hip3UniverseSnapshot).comparison).toBeNull();
    expect(logDeduplicator.warn).not.toHaveBeenCalledWith(expect.stringContaining('more than 1 % apart'), expect.anything());
  });

  it('skips the tour while allPerpMetas is unavailable', async () => {
    const service = fresh();
    metasGet.mockResolvedValue(null);
    await service.tick(T0);
    expect(getSnapshots).not.toHaveBeenCalled();
    expect(await service.getUniverse()).toBeNull();
  });

  it('reads nothing, and reports no failure, when no DEX has a live market', async () => {
    const service = fresh();
    metasGet.mockResolvedValue([{ universe: [{ name: 'BTC' }] }, { universe: [{ name: 'flx:Z', isDelisted: true }] }]);
    await service.tick(T0);
    expect(getSnapshots).not.toHaveBeenCalled();
    expect(logDeduplicator.error).not.toHaveBeenCalled();
    const universe = (await service.getUniverse()) as Hip3UniverseSnapshot;
    expect(universe.readAt).toBe(T0);
    expect(universe.markets).toEqual([{ coin: 'flx:Z', dex: 'flx', isHalted: true, maxLeverage: null, reference: null, live: null }]);
  });

  it('serves the copy in Redis to a process that has none of its own', async () => {
    const reader = fresh();
    expect(await reader.getUniverse()).toBeNull();
    const writer = fresh();
    await writer.tick(T0);
    expect(((await reader.getUniverse()) as Hip3UniverseSnapshot).readAt).toBe(T0);
  });

  it('starts nothing when HIP3_UNIVERSE_ENABLED=false', async () => {
    process.env.HIP3_UNIVERSE_ENABLED = 'false';
    const service = fresh();
    service.startPolling();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(stream.start).not.toHaveBeenCalled();
    expect(getSnapshots).not.toHaveBeenCalled();
    expect(await service.getUniverse()).toBeNull();
  });

  it('starts the stream and the loop, and stops both', async () => {
    const service = fresh();
    service.startPolling();
    service.startPolling();
    expect(stream.start).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(0);
    expect(getSnapshots).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(HIP3_READ_EVERY_MS + 5_000);
    expect(getSnapshots).toHaveBeenCalledTimes(4);
    service.stopPolling();
    expect(stream.stop).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(5 * HIP3_READ_EVERY_MS);
    expect(getSnapshots).toHaveBeenCalledTimes(4);
  });
});
