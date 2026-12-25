import {
  SPOT_DAILY_FALLBACK_PACE_MS,
  SPOT_DAILY_KEY,
  SPOT_DAILY_LOCK,
  SPOT_DAILY_PACE_MS,
  SPOT_DAILY_RETRY_MS,
  SPOT_DAILY_SAVE_EVERY,
  SPOT_DAILY_TICK_MS,
  SPOT_DAILY_TTL_S,
} from '../../../constants/spot';
import { spotDailyCopySchema, type SpotDailyCopy } from '../../../contracts/spot/copies';
import { hyperliquidHasRoom } from '../../../clients/hyperliquid/fast-poll';
import { redisService } from '../../../core/redis.service';
import { withDistributedLock } from '../../../utils/distributedLock';
import { startGuardedInterval } from '../../../utils/guardedInterval';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { ReferenceDeferred } from '../../perps/perps.reference.service';
import { spotCandleReader, type SpotCandleRead } from './spot.candles';
import { parseCopy } from './spot.copy.reader';
import { lastCompleteDay, mergeDailyPair, pairsDue, readFrom } from './spot.daily';
import type { SpotModel, SpotPair } from './spot.model';
import { SpotModelReader } from './spot.model.reader';
import { spotDailyVolumesEnabled } from './spot.switches';

const LOCK_TTL_S = 60;

/** What the loop leans on. Every one has a default; the tests give fakes. */
export interface SpotDailyDeps {
  model: () => Promise<SpotModel | null>;
  candles: SpotCandleRead;
  /** `read` answers undefined when Redis cannot be read, null when nothing is stored. */
  store: { read(key: string): Promise<string | null | undefined>; write(key: string, value: string, ttlS: number): Promise<void> };
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps = (): SpotDailyDeps => ({
  model: () => SpotModelReader.getInstance().get(),
  candles: spotCandleReader(hyperliquidHasRoom),
  store: {
    read: async (key) => (await redisService.mget([key]))?.[0],
    write: (key, value, ttlS) => redisService.set(key, value, ttlS),
  },
  lock: withDistributedLock,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/**
 * The daily volumes of every listed pair, 60 days kept in one Redis copy: a first fill paced one pair every 3 seconds (6 while Hyperliquid answers),
 * then one pass after each midnight UTC that reads each pair from the last day it holds. A pair that fails keeps what
 * it had and is tried again an hour later; the copy says up to which day every pair was asked.
 */
export class SpotDailyService {
  private static instance: SpotDailyService;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  /** After a failed read, the pair's next try. */
  private readonly retryAt = new Map<string, number>();

  constructor(private readonly deps: SpotDailyDeps = defaultDeps()) {}

  public static getInstance(): SpotDailyService {
    if (!SpotDailyService.instance) SpotDailyService.instance = new SpotDailyService();
    return SpotDailyService.instance;
  }

  /** No-op when switched off (`spotDailyVolumesEnabled`). */
  public startPolling(): void {
    if (this.timer || !spotDailyVolumesEnabled()) return;
    this.stopped = false;
    this.timer = startGuardedInterval('Spot daily volumes', () => this.tick(), SPOT_DAILY_TICK_MS);
  }

  public stopPolling(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A pass over the pairs that are due, if any. Public for the tests; never throws. */
  public async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const work = await this.work();
      if (work) await this.deps.lock(SPOT_DAILY_LOCK, LOCK_TTL_S, () => this.pass(), { renew: true });
    } catch (error) {
      logDeduplicator.warn('Spot daily volumes: a pass failed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.running = false;
    }
  }

  /** What there is to do, from the stored copy; null when nothing is, or when Redis or the market cannot be read. */
  private async work(): Promise<{ model: SpotModel; copy: SpotDailyCopy; due: SpotPair[] } | null> {
    const [model, raw] = await Promise.all([this.deps.model(), this.deps.store.read(SPOT_DAILY_KEY)]);
    // Redis unreadable: a fill started from nothing would replace the stored days.
    if (!model || raw === undefined) return null;
    const copy: SpotDailyCopy = parseCopy(raw, spotDailyCopySchema) ?? { passedDay: null, pairs: {} };
    const now = this.deps.now();
    const due = pairsDue(model, copy.pairs, now).filter((pair) => (this.retryAt.get(pair.coin) ?? 0) <= now);
    const unmarked = (copy.passedDay ?? 0) < lastCompleteDay(now);
    return due.length > 0 || unmarked ? { model, copy, due } : null;
  }

  private async pass(): Promise<void> {
    // Read again under the lock: another instance may have just done the pass.
    const work = await this.work();
    if (!work) return;
    const { model, copy, due } = work;
    const target = lastCompleteDay(this.deps.now());
    let unsaved = 0;
    let failed = 0;
    let pause = SPOT_DAILY_PACE_MS;
    for (const [index, pair] of due.entries()) {
      if (this.stopped) return;
      if (index > 0) await this.deps.sleep(pause);
      pause = SPOT_DAILY_PACE_MS;
      const now = this.deps.now();
      const held = copy.pairs[pair.coin];
      try {
        const traded = (pair.volumeQuote ?? 0) > 0;
        const { candles, source } = await this.deps.candles(pair.coin, readFrom(held, now), now, traded);
        copy.pairs[pair.coin] = mergeDailyPair(held, candles, source, now);
        if (source === 'hyperliquid') pause = SPOT_DAILY_FALLBACK_PACE_MS;
        this.retryAt.delete(pair.coin);
        unsaved += 1;
      } catch (error) {
        if (error instanceof ReferenceDeferred) {
          // No weight for the fallback: the pass goes on at a later tick.
          if (unsaved > 0) await this.save(model, copy);
          return;
        }
        failed += 1;
        this.retryAt.set(pair.coin, now + SPOT_DAILY_RETRY_MS);
        logDeduplicator.warn('Spot daily volumes: a pair could not be read', { coin: pair.coin, error: error instanceof Error ? error.message : String(error) });
      }
      if (unsaved >= SPOT_DAILY_SAVE_EVERY) {
        await this.save(model, copy);
        unsaved = 0;
      }
    }
    copy.passedDay = target;
    await this.save(model, copy);
    if (due.length > 0) logDeduplicator.info('Spot daily volumes: pass done', { read: due.length - failed, failed });
  }

  /** The copy without the pairs that left the list. */
  private async save(model: SpotModel, copy: SpotDailyCopy): Promise<void> {
    const listed = new Set(model.pairs.map((pair) => pair.coin));
    copy.pairs = Object.fromEntries(Object.entries(copy.pairs).filter(([coin]) => listed.has(coin)));
    await this.deps.store.write(SPOT_DAILY_KEY, JSON.stringify(copy), SPOT_DAILY_TTL_S);
  }
}
