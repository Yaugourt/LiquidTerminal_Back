import { HypeDexerInfoClient } from '../../clients/hypedexer/rest/info/info.client';
import {
  OFF_HOURS_KEY,
  OFF_HOURS_LOCK,
  OFF_HOURS_LOCK_TTL_S,
  OFF_HOURS_MARKETS,
  OFF_HOURS_MEMO_MS,
  OFF_HOURS_TICK_MS,
  OFF_HOURS_TRIES,
} from '../../constants/hip3.off-hours';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { takeTry } from '../../utils/paid-read-guard';
import { serializeFigures } from '../../utils/serializeFigures';
import { strictRedis, type StrictStorage } from '../../utils/strict-redis';
import type { SerializedAnswer } from '../perps/perps.markets';
import { PerpsSnapshotService } from '../perps/perps.snapshot.service';
import { buildOffHours, daySums, emptyOffHoursStore, foldJob, jobWindow, missingSpan, nextMarket, type OffHoursJob, type OffHoursStore } from './hip3.off-hours';
import { hip3OffHoursEnabled } from './hip3.switches';

export interface OffHoursDeps {
  storage: StrictStorage;
  /** The paid read: a market's hourly candles between two times, through the relay. */
  candles: (market: string, startTime: number, endTime: number) => Promise<unknown[]>;
  /** The largest HIP-3 stock markets by 24 h volume, from the market snapshot (copies only); null when fewer than asked are known. */
  stocks: (count: number) => Promise<string[] | null>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  now: () => number;
}

async function largestStocks(count: number): Promise<string[] | null> {
  const snapshot = await PerpsSnapshotService.getInstance().get();
  const stocks = (snapshot?.perps.rows ?? [])
    .filter((row) => row.dex !== null && row.category === 'stocks' && (row.volume24hUsd ?? 0) > 0)
    .sort((a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0));
  return stocks.length >= count ? stocks.slice(0, count).map((row) => row.id) : null;
}

const defaultDeps = (): OffHoursDeps => ({
  storage: strictRedis,
  candles: (market, startTime, endTime) => HypeDexerInfoClient.getInstance().candleSnapshot(market, '1h', startTime, endTime),
  stocks: largestStocks,
  lock: withDistributedLock,
  enabled: hip3OffHoursEnabled,
  now: Date.now,
});

/**
 * The hourly candles of the ten largest HIP-3 stock markets, read once a day and kept in Redis as dollars per New York day,
 * for `GET /hip3/off-hours`. PAID: 2 credits + 1 per 10 candles a market, 30 days once (74 a market), then one day a day
 * (5 a market). OFF unless `HIP3_OFF_HOURS_ENABLED=true`: off, nothing is started or read. A visitor never starts a read.
 */
export class OffHoursService {
  private static instance: OffHoursService;

  private timer: NodeJS.Timeout | null = null;
  private held: { until: number; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: OffHoursDeps = defaultDeps()) {}

  public static getInstance(): OffHoursService {
    if (!OffHoursService.instance) OffHoursService.instance = new OffHoursService();
    return OffHoursService.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    logDeduplicator.info('HIP-3 off-hours volume: switched on');
    this.timer = startGuardedInterval('HIP-3 off-hours volume', () => this.step(), OFF_HOURS_TICK_MS);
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
      await this.deps.lock(OFF_HOURS_LOCK, OFF_HOURS_LOCK_TTL_S, () => this.read(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('HIP-3 off-hours volume: a read failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async read(): Promise<void> {
    let store = await this.load();
    if (!store.job) {
      const span = missingSpan(store, this.deps.now());
      const markets = span && (await this.deps.stocks(OFF_HOURS_MARKETS));
      if (!span || !markets) return;
      store = await this.save({ ...store, job: { ...span, markets, done: {}, fails: {} } });
    }
    for (let job = store.job; job; job = store.job) {
      const market = nextMarket(job);
      if (!market) {
        await this.save(foldJob(store, this.deps.now()));
        return;
      }
      const tries = takeTry(store.tries, this.deps.now(), OFF_HOURS_TRIES);
      if (!tries) return;
      store = await this.readMarket({ ...store, tries }, job, market);
    }
  }

  /** The paid read of one market. The try is stored before the call: when it cannot be, there is no call. */
  private async readMarket(store: OffHoursStore, job: OffHoursJob, market: string): Promise<OffHoursStore> {
    await this.save(store);
    const window = jobWindow(job);
    let candles: unknown[];
    try {
      candles = await this.deps.candles(market, window.startTime, window.endTime);
    } catch (error) {
      await this.save({ ...store, job: { ...job, fails: { ...job.fails, [market]: (job.fails[market] ?? 0) + 1 } } });
      throw error;
    }
    return this.save({ ...store, job: { ...job, done: { ...job.done, [market]: daySums(candles, window) } }, tries: { ...store.tries, failedAt: null } });
  }

  private async load(): Promise<OffHoursStore> {
    const raw = await this.deps.storage.load(OFF_HOURS_KEY);
    return raw ? { ...emptyOffHoursStore(), ...(JSON.parse(raw) as OffHoursStore) } : emptyOffHoursStore();
  }

  private async save(store: OffHoursStore): Promise<OffHoursStore> {
    await this.deps.storage.save(OFF_HOURS_KEY, JSON.stringify(store));
    return store;
  }

  /** `GET /hip3/off-hours`: from the record alone. */
  public async answer(): Promise<SerializedAnswer> {
    const now = this.deps.now();
    if (this.held && now < this.held.until) return this.held.answer;
    const store = this.deps.enabled() ? await this.load() : null;
    const answer = serializeFigures('hip3-off-hours', buildOffHours(store, now));
    this.held = { until: now + OFF_HOURS_MEMO_MS, answer };
    return answer;
  }
}
