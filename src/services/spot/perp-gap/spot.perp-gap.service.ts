import { HypeDexerInfoClient } from '../../../clients/hypedexer/rest/info/info.client';
import {
  PERP_GAP_KEY,
  PERP_GAP_LOCK,
  PERP_GAP_LOCK_TTL_S,
  PERP_GAP_MEMO_MS,
  PERP_GAP_PAIRS,
  PERP_GAP_SPOT_COPY_KEY,
  PERP_GAP_TICK_MS,
  PERP_GAP_TRIES,
  type PerpGapId,
} from '../../../constants/spot.perp-gap';
import type { PriceSeries } from '../../../contracts/perps/series';
import { withDistributedLock } from '../../../utils/distributedLock';
import { startGuardedInterval } from '../../../utils/guardedInterval';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { takeTry } from '../../../utils/paid-read-guard';
import { serializeFigures } from '../../../utils/serializeFigures';
import { strictRedis, type StrictStorage } from '../../../utils/strict-redis';
import type { SerializedAnswer } from '../../perps/perps.markets';
import { PerpsSeriesReader } from '../../perps/perps.series.reader';
import { spotPerpGapEnabled } from '../section/spot.switches';
import { buildPerpGap, emptyPerpGapStore, recordOf, spotCoins, spotWindow, withPerpLine, withSpotCandles, type PerpGapStore } from './spot.perp-gap';

export interface PerpGapDeps {
  storage: StrictStorage;
  /** The paid read: a spot pair's hourly candles between two times, through the relay. */
  candles: (coin: string, startTime: number, endTime: number) => Promise<unknown[]>;
  /** The perp price lines the Perpetuals page keeps (no upstream call); null when there is none. */
  perpLines: () => Promise<Readonly<Record<string, PriceSeries>> | null>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): PerpGapDeps => ({
  storage: strictRedis,
  candles: (coin, startTime, endTime) => HypeDexerInfoClient.getInstance().candleSnapshot(coin, '1h', startTime, endTime),
  perpLines: async () => (await PerpsSeriesReader.getInstance().get())?.data.price ?? null,
  lock: withDistributedLock,
  enabled: spotPerpGapEnabled,
  now: Date.now,
});

/**
 * The hourly closes of the HYPE, UBTC, UETH and USOL spot pairs against USDC beside those of the four perps, 7 days, kept
 * in Redis for `GET /spot/perp-gap`. PAID: the spot side only, 2 credits + 1 per 10 candles a pair: the 7 days once (19 a
 * pair), then each closed hour (3 a pair). OFF unless `SPOT_PERP_GAP_ENABLED=true`: off, nothing is started or read. A
 * visitor never starts a read.
 */
export class PerpGapService {
  private static instance: PerpGapService;

  private timer: NodeJS.Timeout | null = null;
  private held: { until: number; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: PerpGapDeps = defaultDeps()) {}

  public static getInstance(): PerpGapService {
    if (!PerpGapService.instance) PerpGapService.instance = new PerpGapService();
    return PerpGapService.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    logDeduplicator.info('Spot perp gap: switched on');
    this.timer = startGuardedInterval('Spot perp gap', () => this.step(), PERP_GAP_TICK_MS);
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
      await this.deps.lock(PERP_GAP_LOCK, PERP_GAP_LOCK_TTL_S, () => this.read(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('Spot perp gap: a read failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async read(): Promise<void> {
    let store = await this.load();
    const lines = await this.deps.perpLines();
    if (!lines) return;
    const withLine = PERP_GAP_PAIRS.filter(({ id }) => lines[id]);
    for (const { id } of withLine) store = { ...store, pairs: { ...store.pairs, [id]: withPerpLine(recordOf(store, id), lines[id], this.deps.now()) } };
    store = await this.save(store);

    // A pair with no perp line has nothing to be set against: its spot candles are not bought.
    const coins = spotCoins(await this.deps.storage.load(PERP_GAP_SPOT_COPY_KEY));
    for (const { id } of withLine) {
      const coin = coins[id];
      const window = coin && spotWindow(recordOf(store, id), this.deps.now());
      if (!coin || !window) continue;
      const tries = takeTry(store.tries, this.deps.now(), PERP_GAP_TRIES);
      if (!tries) return;
      store = await this.readPair({ ...store, tries }, id, coin, window);
    }
  }

  /** The paid read of one pair. The try is stored before the call: when it cannot be, there is no call. */
  private async readPair(store: PerpGapStore, id: PerpGapId, coin: string, window: { startTime: number; endTime: number }): Promise<PerpGapStore> {
    await this.save(store);
    const candles = await this.deps.candles(coin, window.startTime, window.endTime);
    const record = withSpotCandles(recordOf(store, id), candles, window, this.deps.now());
    return this.save({ pairs: { ...store.pairs, [id]: record }, tries: { ...store.tries, failedAt: null } });
  }

  private async load(): Promise<PerpGapStore> {
    const raw = await this.deps.storage.load(PERP_GAP_KEY);
    return raw ? { ...emptyPerpGapStore(), ...(JSON.parse(raw) as PerpGapStore) } : emptyPerpGapStore();
  }

  private async save(store: PerpGapStore): Promise<PerpGapStore> {
    await this.deps.storage.save(PERP_GAP_KEY, JSON.stringify(store));
    return store;
  }

  /** `GET /spot/perp-gap`: from the record alone. */
  public async answer(): Promise<SerializedAnswer> {
    const now = this.deps.now();
    if (this.held && now < this.held.until) return this.held.answer;
    const store = this.deps.enabled() ? await this.load() : null;
    const answer = serializeFigures('spot-perp-gap', buildPerpGap(store, now));
    this.held = { until: now + PERP_GAP_MEMO_MS, answer };
    return answer;
  }
}
