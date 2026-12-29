import {
  NEW_MARKET_VOLUME_KEY,
  NEW_MARKET_VOLUME_LOCK,
  NEW_MARKET_VOLUME_LOCK_TTL_S,
  NEW_MARKET_VOLUME_MEMO_MS,
  NEW_MARKET_VOLUME_READS_PER_RUN,
  NEW_MARKET_VOLUME_TICK_MS,
} from '../../constants/hip3.new-market-volume';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import { strictRedis, type StrictStorage } from '../../utils/strict-redis';
import { backgroundCandles, CandlesDeferred, type BackgroundCandles } from '../candles/background-candles';
import type { SerializedAnswer } from '../perps/perps.markets';
import {
  buildNewMarketVolume,
  dayEndHour,
  dueDays,
  emptyNewMarketStore,
  fromCandles,
  fromTable,
  marketWindow,
  mayRead,
  withFailure,
  withListings,
  type DueDay,
  type Listing,
  type NewMarketStore,
} from './hip3.new-market-volume';
import { Hip3RegistrationsReader } from './hip3.registrations.reader';
import { hip3NewMarketVolumeEnabled } from './hip3.switches';

export interface NewMarketVolumeDeps {
  storage: StrictStorage;
  /** Hyperliquid's day candles of a market between two times. */
  candles: BackgroundCandles;
  /** The registrations from the digest its loop keeps (no upstream call); null when there is none. */
  listings: () => Promise<readonly Listing[] | null>;
  /** Our hourly table: the 24 h volume of each market at each hour asked, where it holds one, by `tableKey`. */
  volumes: (hours: ReadonlyArray<{ market: string; hourMs: number }>) => Promise<ReadonlyMap<string, number>>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): NewMarketVolumeDeps => ({
  storage: strictRedis,
  candles: backgroundCandles('1d'),
  listings: async () => (await Hip3RegistrationsReader.getInstance().get())?.rows ?? null,
  // Loaded when first asked: the routes of the section open no database.
  volumes: async (hours) => {
    const { PerpMarketHourlyRepository } = await import('../../repositories/prisma/perp-market-hourly.repository');
    return new PerpMarketHourlyRepository().readVolumesAt(hours);
  },
  lock: withDistributedLock,
  enabled: hip3NewMarketVolumeEnabled,
  now: Date.now,
});

/**
 * Each HIP-3 market's volume 1, 7, 30 and 90 days after listing, kept in Redis, for `GET /hip3/new-market-volume`. A day our
 * hourly table holds needs no read. The others: one read of Hyperliquid's day candles a market (weight 21 at most), ten
 * markets a look at most. OFF unless `HIP3_NEW_MARKET_VOLUME_ENABLED=true`: off, nothing is started or read. A visitor never
 * starts a read.
 */
export class NewMarketVolumeService {
  private static instance: NewMarketVolumeService;

  private timer: NodeJS.Timeout | null = null;
  private held: { until: number; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: NewMarketVolumeDeps = defaultDeps()) {}

  public static getInstance(): NewMarketVolumeService {
    if (!NewMarketVolumeService.instance) NewMarketVolumeService.instance = new NewMarketVolumeService();
    return NewMarketVolumeService.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    logDeduplicator.info('HIP-3 new market volume: switched on');
    this.timer = startGuardedInterval('HIP-3 new market volume', () => this.step(), NEW_MARKET_VOLUME_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look. Never throws: what failed is tried again later. */
  public async step(): Promise<void> {
    if (!this.deps.enabled()) return;
    try {
      await this.deps.lock(NEW_MARKET_VOLUME_LOCK, NEW_MARKET_VOLUME_LOCK_TTL_S, () => this.fill(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('HIP-3 new market volume: a step failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async fill(): Promise<void> {
    let store = await this.load();
    const listings = await this.deps.listings();
    if (!listings) return;
    store = { ...withListings(store, listings), checkedAt: this.deps.now() };
    const due = dueDays(store, this.deps.now());
    // Our table first. If it cannot be read, this throws and no candle is asked: what it holds is not known.
    if (due.length > 0) store = fromTable(store, due, await this.deps.volumes(due.map(({ market, start }) => ({ market, hourMs: dayEndHour(start) }))));
    store = await this.save(store);

    const byMarket = new Map<string, DueDay[]>();
    for (const entry of dueDays(store, this.deps.now())) byMarket.set(entry.market, [...(byMarket.get(entry.market) ?? []), entry]);
    let reads = 0;
    for (const [market, days] of byMarket) {
      if (reads >= NEW_MARKET_VOLUME_READS_PER_RUN) return;
      if (!mayRead(store.markets[market], this.deps.now())) continue;
      reads += 1;
      const window = marketWindow(days);
      let candles: unknown[];
      try {
        candles = await this.deps.candles(market, window.startTime, window.endTime);
      } catch (error) {
        if (error instanceof CandlesDeferred) return;
        logDeduplicator.warn('HIP-3 new market volume: a market could not be read', { market, error: error instanceof Error ? error.message : String(error) });
        store = await this.save(withFailure(store, market, this.deps.now()));
        continue;
      }
      store = await this.save(fromCandles(store, days, candles));
    }
  }

  private async load(): Promise<NewMarketStore> {
    const raw = await this.deps.storage.load(NEW_MARKET_VOLUME_KEY);
    return raw ? { ...emptyNewMarketStore(), ...(JSON.parse(raw) as NewMarketStore) } : emptyNewMarketStore();
  }

  private async save(store: NewMarketStore): Promise<NewMarketStore> {
    await this.deps.storage.save(NEW_MARKET_VOLUME_KEY, JSON.stringify(store));
    return store;
  }

  /** `GET /hip3/new-market-volume`: from the record alone. */
  public async answer(): Promise<SerializedAnswer> {
    const now = this.deps.now();
    if (this.held && now < this.held.until) return this.held.answer;
    const store = this.deps.enabled() ? await this.load() : null;
    const answer = serializeFigures('hip3-new-market-volume', buildNewMarketVolume(store, now));
    this.held = { until: now + NEW_MARKET_VOLUME_MEMO_MS, answer };
    return answer;
  }
}
