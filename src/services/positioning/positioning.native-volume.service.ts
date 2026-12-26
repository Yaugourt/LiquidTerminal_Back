import {
  POSITIONING_LIST_SIZE,
  POSITIONING_NATIVE_COINS_LIMIT,
  POSITIONING_NATIVE_CONCURRENCY,
  POSITIONING_NATIVE_EVERY_MS,
  POSITIONING_NATIVE_FIRST_DELAY_MS,
  POSITIONING_NATIVE_KEEP_S,
  POSITIONING_NATIVE_KEY,
  POSITIONING_NATIVE_LOCK,
  POSITIONING_NATIVE_LOCK_TTL_S,
  POSITIONING_NATIVE_TRUST_MS,
} from '../../constants/perps.positioning';
import { redisService } from '../../core/redis.service';
import { withDistributedLock } from '../../utils/distributedLock';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { IndexerUsersService } from '../indexer/indexer-users.service';
import { TopTradersService } from '../toptraders/toptraders.service';
import { nativeVolumeOf } from './positioning.derive';

/** The copy in Redis: when it was read, and each candidate's native volume of the 24 hours before (USD). */
export interface NativeVolumeCopy {
  readAt: number;
  volumes: Record<string, number>;
}

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface NativeVolumeDeps {
  lists: Pick<TopTradersService, 'getTopTraders'>;
  coins: Pick<IndexerUsersService, 'getUserCoins'>;
  store: { get(key: string): Promise<string | null>; set(key: string, value: string, ttlS: number): Promise<void> };
  lock: typeof withDistributedLock;
  now: () => number;
}

const defaultDeps = (): NativeVolumeDeps => ({
  lists: TopTradersService.getInstance(),
  coins: IndexerUsersService.getInstance(),
  store: { get: (key) => redisService.get(key), set: (key, value, ttlS) => redisService.set(key, value, ttlS) },
  lock: withDistributedLock,
  now: Date.now,
});

const DAY_MS = 86_400_000;

/**
 * Reads the copy the positioning loop filters its cohort with: address to native volume, or null when there is
 * no copy, it does not parse, or it is older than `POSITIONING_NATIVE_TRUST_MS` (the loop then keeps every wallet,
 * as before this filter existed).
 */
export async function readNativeVolumes(
  store: Pick<NativeVolumeDeps['store'], 'get'>,
  now: number
): Promise<Map<string, number> | null> {
  try {
    const raw = await store.get(POSITIONING_NATIVE_KEY);
    if (!raw) return null;
    const copy = JSON.parse(raw) as Partial<NativeVolumeCopy>;
    if (typeof copy.readAt !== 'number' || !copy.volumes || typeof copy.volumes !== 'object') return null;
    if (now - copy.readAt > POSITIONING_NATIVE_TRUST_MS) return null;
    const map = new Map<string, number>();
    for (const [address, volume] of Object.entries(copy.volumes)) if (typeof volume === 'number' && Number.isFinite(volume)) map.set(address, volume);
    return map;
  } catch {
    return null;
  }
}

/**
 * Once an hour, the native volume of the cohort's candidates (the two top-trader lists the loop picks from, at most
 * 100 wallets): one read of each wallet's last 24 hours coin by coin, two at a time, under a lock so one instance
 * reads. A wallet whose read fails is left out of the copy, so the loop keeps it. Follows the page's switch
 * (`PERPS_POSITIONING_ENABLED=false` reads nothing) and its own (`PERPS_POSITIONING_NATIVE_FILTER_ENABLED=false`).
 * Never throws.
 */
export class PositioningNativeVolumeService {
  private static instance: PositioningNativeVolumeService;
  private firstRun: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: NativeVolumeDeps = defaultDeps()) {}

  public static getInstance(): PositioningNativeVolumeService {
    if (!PositioningNativeVolumeService.instance) PositioningNativeVolumeService.instance = new PositioningNativeVolumeService();
    return PositioningNativeVolumeService.instance;
  }

  public static enabled(): boolean {
    return enabledUnlessFalseEnv('PERPS_POSITIONING_ENABLED') && enabledUnlessFalseEnv('PERPS_POSITIONING_NATIVE_FILTER_ENABLED');
  }

  /** One run. @returns the wallets read, or 0 when switched off or another instance holds the lock. */
  public async run(): Promise<number> {
    if (!PositioningNativeVolumeService.enabled()) return 0;
    let read = 0;
    try {
      await this.deps.lock(POSITIONING_NATIVE_LOCK, POSITIONING_NATIVE_LOCK_TTL_S, async () => {
        const [byVolume, byPnl] = await Promise.all([
          this.deps.lists.getTopTraders({ sort: 'volume', limit: POSITIONING_LIST_SIZE }),
          this.deps.lists.getTopTraders({ sort: 'pnl_pos', limit: POSITIONING_LIST_SIZE }),
        ]);
        const candidates = [...new Set([...byVolume.data, ...byPnl.data].map((row) => row.user?.toLowerCase()).filter((a): a is string => Boolean(a)))];
        const end = this.deps.now();
        const window = { start_time: new Date(end - DAY_MS).toISOString(), end_time: new Date(end).toISOString(), limit: POSITIONING_NATIVE_COINS_LIMIT };
        const volumes: Record<string, number> = {};
        let cursor = 0;
        const worker = async (): Promise<void> => {
          while (cursor < candidates.length) {
            const address = candidates[cursor++];
            try {
              const volume = nativeVolumeOf(await this.deps.coins.getUserCoins(address, window));
              if (volume !== null) {
                volumes[address] = volume;
                read += 1;
              }
            } catch {
              // Left out of the copy: the loop keeps a wallet it knows nothing of.
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(POSITIONING_NATIVE_CONCURRENCY, candidates.length) }, worker));
        if (read === 0) throw new Error('no candidate could be read');
        const copy: NativeVolumeCopy = { readAt: end, volumes };
        await this.deps.store.set(POSITIONING_NATIVE_KEY, JSON.stringify(copy), POSITIONING_NATIVE_KEEP_S);
        const none = Object.values(volumes).filter((v) => v === 0).length;
        logDeduplicator.info('Positioning: native volume of the candidates read', { candidates: candidates.length, read, noNative: none });
      });
    } catch (error) {
      logDeduplicator.warn('Positioning: the native volume run failed, the cohort is not filtered until the next one', {
        read,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return read;
  }

  /** Starts the hourly run (registered with the client initializer), the first one after the start-up burst. */
  public startPolling(): void {
    if (this.timer || this.firstRun) return;
    if (!PositioningNativeVolumeService.enabled()) {
      logDeduplicator.info('Positioning native volume disabled');
      return;
    }
    this.firstRun = setTimeout(() => {
      this.firstRun = null;
      void this.run();
      this.timer = setInterval(() => void this.run(), POSITIONING_NATIVE_EVERY_MS);
      this.timer.unref?.();
    }, POSITIONING_NATIVE_FIRST_DELAY_MS);
    this.firstRun.unref?.();
    logDeduplicator.info('Positioning native volume started');
  }

  public stopPolling(): void {
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.timer) clearInterval(this.timer);
    this.firstRun = null;
    this.timer = null;
  }
}
