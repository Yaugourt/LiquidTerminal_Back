/** The hourly read of the cohort candidates' native volume, and the copy the positioning loop filters with. */
jest.mock('../../../src/utils/logDeduplicator', () => ({
  logDeduplicator: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../src/core/redis.service', () => ({ redisService: {} }));
import { POSITIONING_NATIVE_KEY, POSITIONING_NATIVE_TRUST_MS } from '../../../src/constants/perps.positioning';
import { PositioningNativeVolumeService, readNativeVolumes, type NativeVolumeDeps } from '../../../src/services/positioning/positioning.native-volume.service';

const NOW = Date.UTC(2026, 11, 15, 12);
const wallet = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
const list = (...ns: number[]) => ({ data: ns.map((n) => ({ user: wallet(n), tradeCount: 1, totalVolume: 1, winRate: 0, totalPnl: 0 })) });

function deps(coins: (address: string) => Promise<unknown>): { deps: NativeVolumeDeps; saved: Map<string, string>; calls: string[] } {
  const saved = new Map<string, string>();
  const calls: string[] = [];
  return {
    saved,
    calls,
    deps: {
      lists: { getTopTraders: jest.fn(async ({ sort }: { sort?: string }) => (sort === 'volume' ? list(1, 2, 3) : list(3, 4))) as never },
      coins: { getUserCoins: jest.fn(async (address: string) => { calls.push(address); return coins(address); }) as never },
      store: { get: async (key) => saved.get(key) ?? null, set: async (key, value) => { saved.set(key, value); } },
      lock: (async (_key: string, _ttl: number, fn: () => Promise<unknown>) => fn()) as never,
      now: () => NOW,
    },
  };
}

describe('PositioningNativeVolumeService', () => {
  const env = process.env;
  beforeEach(() => { process.env = { ...env }; });
  afterAll(() => { process.env = env; });

  it('reads each candidate of the two lists once and keeps its native volume', async () => {
    const { deps: d, saved, calls } = deps(async (address) =>
      address === wallet(1) ? [{ coin: 'xyz:SP500', total_volume: 9 }] : address === wallet(2) ? Promise.reject(new Error('down')) : [{ coin: 'BTC', total_volume: 7 }]
    );
    expect(await new PositioningNativeVolumeService(d).run()).toBe(3);
    expect(calls.sort()).toEqual([wallet(1), wallet(2), wallet(3), wallet(4)].sort());
    const copy = JSON.parse(saved.get(POSITIONING_NATIVE_KEY) ?? '{}');
    expect(copy).toEqual({ readAt: NOW, volumes: { [wallet(1)]: 0, [wallet(3)]: 7, [wallet(4)]: 7 } });
  });

  it('writes nothing when no candidate could be read, and nothing at all when switched off', async () => {
    const failing = deps(async () => Promise.reject(new Error('down')));
    expect(await new PositioningNativeVolumeService(failing.deps).run()).toBe(0);
    expect(failing.saved.size).toBe(0);
    process.env.PERPS_POSITIONING_NATIVE_FILTER_ENABLED = 'false';
    const off = deps(async () => []);
    expect(await new PositioningNativeVolumeService(off.deps).run()).toBe(0);
    expect(off.calls).toEqual([]);
  });

  it('gives the loop the copy while it is fresh, and nothing once it is too old or garbled', async () => {
    const store = (value: string | null) => ({ get: async () => value });
    const copy = JSON.stringify({ readAt: NOW, volumes: { [wallet(1)]: 0, [wallet(2)]: 12 } });
    expect(await readNativeVolumes(store(copy), NOW)).toEqual(new Map([[wallet(1), 0], [wallet(2), 12]]));
    expect(await readNativeVolumes(store(copy), NOW + POSITIONING_NATIVE_TRUST_MS + 1)).toBeNull();
    expect(await readNativeVolumes(store('{'), NOW)).toBeNull();
    expect(await readNativeVolumes(store(null), NOW)).toBeNull();
  });
});
