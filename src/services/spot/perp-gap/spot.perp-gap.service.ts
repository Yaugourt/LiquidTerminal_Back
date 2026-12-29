import {
  PERP_GAP_KEY,
  PERP_GAP_LOCK,
  PERP_GAP_LOCK_TTL_S,
  PERP_GAP_MEMO_MS,
  PERP_GAP_PAIRS,
  PERP_GAP_SPOT_COPY_KEY,
  PERP_GAP_TICK_MS,
  type PerpGapId,
} from '../../../constants/spot.perp-gap';
import type { PriceSeries } from '../../../contracts/perps/series';
import { withDistributedLock } from '../../../utils/distributedLock';
import { startGuardedInterval } from '../../../utils/guardedInterval';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { serializeFigures } from '../../../utils/serializeFigures';
import { strictRedis, type StrictStorage } from '../../../utils/strict-redis';
import { backgroundCandles, CandlesDeferred, type BackgroundCandles } from '../../candles/background-candles';
import type { SerializedAnswer } from '../../perps/perps.markets';
import { PerpsSeriesReader } from '../../perps/perps.series.reader';
import { spotPerpGapEnabled } from '../section/spot.switches';
import { buildPerpGap, emptyPerpGapStore, mayRead, recordOf, spotCoins, spotWindow, withPerpLine, withSpotCandles, type PerpGapRecord, type PerpGapStore } from './spot.perp-gap';

export interface PerpGapDeps {
  storage: StrictStorage;
  /** Hyperliquid's hourly candles of a spot pair between two times. */
  candles: BackgroundCandles;
  /** The perp price lines the Perpetuals page keeps (no upstream call); null when there is none. */
  perpLines: () => Promise<Readonly<Record<string, PriceSeries>> | null>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): PerpGapDeps => ({
  storage: strictRedis,
  candles: backgroundCandles('1h'),
  perpLines: async () => (await PerpsSeriesReader.getInstance().get())?.data.price ?? null,
  lock: withDistributedLock,
  enabled: spotPerpGapEnabled,
  now: Date.now,
});

/**
 * The hourly closes of the HYPE, UBTC, UETH and USOL spot pairs against USDC beside those of the four perps, 7 days, kept
 * in Redis for `GET /spot/perp-gap`. The spot side only is read, Hyperliquid's `candleSnapshot`, weight 20 + 1 per 60
 * candles: the 7 days once (22 a pair), then each closed hour (20 a pair). OFF unless `SPOT_PERP_GAP_ENABLED=true`: off,
 * nothing is started or read. A visitor never starts a read.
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

    // A pair with no perp line has nothing to be set against: its spot candles are not asked.
    const coins = spotCoins(await this.deps.storage.load(PERP_GAP_SPOT_COPY_KEY));
    // Each pair once a look at most, and one that fails does not stop the next.
    for (const { id } of withLine) {
      const coin = coins[id];
      const record = recordOf(store, id);
      const window = coin && mayRead(record, this.deps.now()) && spotWindow(record, this.deps.now());
      if (!coin || !window) continue;
      let candles: unknown[];
      try {
        candles = await this.deps.candles(coin, window.startTime, window.endTime);
      } catch (error) {
        if (error instanceof CandlesDeferred) return;
        logDeduplicator.warn('Spot perp gap: a pair could not be read', { pair: id, error: error instanceof Error ? error.message : String(error) });
        store = await this.savePair(store, id, { ...record, failedAt: this.deps.now() });
        continue;
      }
      store = await this.savePair(store, id, withSpotCandles(record, candles, window, this.deps.now()));
    }
  }

  private savePair(store: PerpGapStore, id: PerpGapId, record: PerpGapRecord): Promise<PerpGapStore> {
    return this.save({ ...store, pairs: { ...store.pairs, [id]: record } });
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
