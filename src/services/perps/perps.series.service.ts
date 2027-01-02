import {
  PERPS_SERIES_FUNDING_KEY,
  PERPS_SERIES_FUNDING_LOCK,
  PERPS_SERIES_LOCK_TTL_S,
  PERPS_SERIES_PRICE_KEY,
  PERPS_SERIES_PRICE_LOCK,
  PERPS_SERIES_REDIS_TTL_S,
} from '../../constants/perps.cache';
import { SERIES_STEP_MS, type FundingSeries, type PriceSeries, type StoredGroup } from '../../contracts/perps/series';
import type { PerpsRows } from '../../contracts/perps/market-rows';
import { HypeDexerInfoClient, viaInfoProxy } from '../../clients/hypedexer/rest/info/info.client';
import type { Candle } from '../../clients/hypedexer/rest/candles/candles.client';
import { HyperliquidSeriesClient } from '../../clients/hyperliquid/perp/perp.series.client';
import { catchUpMinute } from '../../clients/hyperliquid/catch-up';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { redisService } from '../../core/redis.service';
import { withDistributedLock } from '../../utils/distributedLock';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import {
  SERIES_HOURS,
  fundingSeriesFromRows,
  planPass,
  priceSeriesFromCandles,
  wantedMarkets,
} from './perps.series';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** How often a loop looks at what is due: a new entrant to the lists waits at most this long, plus the read in progress. */
export const SERIES_TICK_MS = 60_000;
/** The hourly burst is spread over about this long (4 minutes: 3 to 5 for 25 to 60 markets)... */
export const SERIES_SPREAD_MS = 240_000;
/** ...with no more than this between two reads (a short list is spread less, never stretched past it). */
export const SERIES_MAX_SPACING_MS = 30_000;
/**
 * A market with no line yet (a new entrant, a cold start) is read at once: only the hourly burst is spread. A read of Hyperliquid
 * for it takes a place of the catch-up reads (`catch-up.ts`): eight of them in 8 seconds weighed 224 on 2026-12-31.
 */
export const SERIES_NEW_SPACING_MS = 1_000;
/** This many failed reads in a row end the pass: the upstream is down, the next tick tries again. */
export const SERIES_MAX_CONSECUTIVE_FAILURES = 5;
/** A market whose read failed is left alone this long. */
export const SERIES_FAILED_RETRY_MS = 10 * 60_000;
/** The copy in Redis gets the stamps of the markets still in the lists at least this often, so none is taken for gone. */
export const SERIES_STAMP_EVERY_MS = 10 * 60_000;

/**
 * Thrown by a reader that would spend Hyperliquid weight while the minute is
 * over `HL_FAST_POLL_MAX_WEIGHT` (BK-L-28). Not a failure: the pass stops, the
 * next tick (a minute later) reads again. These lines are background data and
 * give way to the live pollers.
 */
export class SeriesDeferred extends Error {
  constructor() {
    super('Hyperliquid weight has no room, the read is deferred');
    this.name = 'SeriesDeferred';
  }
}

/** Where a line was read. */
export type SeriesSource = 'hypedexer' | 'hyperliquid';

/** One line read, and from whom. `null`: neither has anything for the market. */
export type LineRead<T> = { line: T; source: SeriesSource } | null;

/** What one line weighs at most on Hyperliquid: 169 funding rows are 28, 168 candles 22. */
const LINE_WEIGHT = { most: 28, least: 20 };

/** How a market's line is read; failures throw. `isNew`: the market has no line yet. */
export interface SeriesReaders {
  price(coin: string, now: number, isNew?: boolean): Promise<LineRead<PriceSeries>>;
  funding(coin: string, now: number, isNew?: boolean): Promise<LineRead<FundingSeries>>;
}

interface ProviderCandles {
  candleSnapshot(coin: string, interval: '1h', startTime: number, endTime: number): Promise<Candle[]>;
}
interface HyperliquidSeries {
  candleSnapshot(coin: string, startTime: number, endTime: number): Promise<Candle[]>;
  fundingHistory(coin: string, startTime: number): Promise<Array<{ time: number; fundingRate: string }>>;
}

/**
 * The reads. Prices: the data indexer first (the reference, 0 Hyperliquid
 * weight, through the `/info` client that bounds calls in flight and request
 * starts, BK-L-27), Hyperliquid when the indexer fails or has no candle for the
 * market (a delisted market, a very new one). Funding: Hyperliquid only (the
 * indexer's funding history was not measured for HIP-3 markets). Every Hyperliquid request is counted
 * by the weight meter (see `HyperliquidSeriesClient`), and none is sent while the
 * minute is over the fast-poll ceiling (`SeriesDeferred`, BK-L-28); one for a
 * market with no line yet asks the place of the catch-up reads instead.
 */
export function seriesReaders(
  provider: ProviderCandles = HypeDexerInfoClient.getInstance(),
  hyperliquid: HyperliquidSeries = HyperliquidSeriesClient.getInstance(),
  hasRoom: () => boolean = hyperliquidHasRoom,
  catchUp: () => boolean = () => catchUpMinute.take('lines', LINE_WEIGHT.most, LINE_WEIGHT.least)
): SeriesReaders {
  const hyperliquidTurn = (isNew: boolean): void => {
    if (!(isNew ? catchUp() : hasRoom())) throw new SeriesDeferred();
  };
  const hourStart = (now: number): number => Math.floor(now / SERIES_STEP_MS) * SERIES_STEP_MS;
  return {
    async price(coin, now, isNew = false) {
      const from = hourStart(now) - SERIES_HOURS * SERIES_STEP_MS;
      const to = hourStart(now) - 1;
      // The proxy failing is logged once per outage, and this read goes to Hyperliquid like an empty answer does.
      const candles = await viaInfoProxy<Candle[] | null>('perpsSeriesCandles', () => provider.candleSnapshot(coin, '1h', from, to), async () => null);
      const fromProvider = candles ? priceSeriesFromCandles(candles, now, Date.now()) : null;
      if (fromProvider) return { line: fromProvider, source: 'hypedexer' };
      hyperliquidTurn(isNew);
      const fromHyperliquid = priceSeriesFromCandles(await hyperliquid.candleSnapshot(coin, from, to), now, Date.now());
      return fromHyperliquid ? { line: fromHyperliquid, source: 'hyperliquid' } : null;
    },
    async funding(coin, now, isNew = false) {
      hyperliquidTurn(isNew);
      const rows = await hyperliquid.fundingHistory(coin, hourStart(now) - SERIES_HOURS * SERIES_STEP_MS);
      const line = fundingSeriesFromRows(rows, now, Date.now());
      return line ? { line, source: 'hyperliquid' } : null;
    },
  };
}

/** What a loop is made of: the group it keeps, the markets it follows and how it reads one. */
export interface SeriesLoopConfig<T extends { readAt: number }> {
  name: 'price' | 'funding';
  redisKey: string;
  lockKey: string;
  wanted: (perps: PerpsRows) => string[];
  read: (coin: string, now: number, isNew: boolean) => Promise<LineRead<T>>;
}

/** What a loop leans on. Every one has a default; the tests give fakes. */
export interface SeriesLoopDeps {
  snapshots: { get(): Promise<PerpsSnapshot | null> };
  store: { get(key: string): Promise<string | null>; set(key: string, value: string, ttlS: number): Promise<void> };
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const defaultDeps = (): SeriesLoopDeps => ({
  snapshots: PerpsSnapshotService.getInstance(),
  store: { get: (key) => redisService.get(key), set: (key, value, ttlS) => redisService.set(key, value, ttlS) },
  lock: withDistributedLock,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
});

/** The pause between two reads of an hourly burst of `count` markets: `SERIES_SPREAD_MS` shared out, between 1 s and 30 s. */
export function spacingFor(count: number): number {
  return Math.min(SERIES_MAX_SPACING_MS, Math.max(SERIES_NEW_SPACING_MS, Math.floor(SERIES_SPREAD_MS / Math.max(1, count))));
}

/**
 * One group of lines kept up to date by a scheduler-owned loop.
 *
 * - Every minute it looks at the markets the Overview lists now (the
 *   snapshot's ranked lists). A market with no line is read at once, 1 s apart;
 *   once an hour (from hh:01, the hour just closed) every line is read again,
 *   the burst spread over about 4 minutes (`spacingFor`), one read at a time.
 * - The wanted set is looked at again after every read, so a market that
 *   enters the lists during a pass is read in that pass, not the next one.
 * - The lines and the time each market was last wanted are one JSON in Redis
 *   (`redisKey`, 4 h), written when something was read or let go and every 10
 *   minutes at least. A market not in the lists for 3 hours is dropped with
 *   its line; so is a line not read for 3 hours.
 * - One writer across instances (`lockKey`, renewed while a pass runs); the
 *   others serve the copy in Redis. A read that fails leaves the market's last
 *   line; 5 in a row end the pass; a failed market is left alone for 10 minutes,
 *   one with nothing upstream until the next hour.
 * - Never started by a request: the routes read the copy.
 */
export class SeriesLoop<T extends { readAt: number }> {
  private running = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  /** This process's last copy, used when Redis cannot give a newer one. */
  private memory: StoredGroup<T> | null = null;
  /** Markets not to ask again yet, with the time they may be asked. */
  private readonly skipUntil = new Map<string, number>();

  constructor(
    private readonly config: SeriesLoopConfig<T>,
    private readonly deps: SeriesLoopDeps = defaultDeps()
  ) {}

  public start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), SERIES_TICK_MS);
    this.timer.unref?.();
  }

  public stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at what is due. Public for the tests; never throws. */
  public async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const wanted = await this.wantedNow();
      if (wanted === null || wanted.length === 0) return;
      if (this.nothingToDo(wanted)) return;
      await this.deps.lock(this.config.lockKey, PERPS_SERIES_LOCK_TTL_S, () => this.pass(wanted), { renew: true });
    } catch (error) {
      logDeduplicator.error('Perps series: a pass failed', {
        group: this.config.name,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.running = false;
    }
  }

  /**
   * True when this process's own last copy says nothing is due, nothing is to be dropped and the stamps are
   * recent: most ticks end here, with no lock and no read of the (about 105 KB) copy in Redis.
   */
  private nothingToDo(wanted: string[]): boolean {
    const memory = this.memory;
    if (!memory) return false;
    const now = this.deps.now();
    if (now - memory.at >= SERIES_STAMP_EVERY_MS) return false;
    const plan = planPass(memory, wanted, now);
    return plan.dropped.length === 0 && plan.due.every((id) => (this.skipUntil.get(id) ?? 0) > now);
  }

  /** The markets the lists have now; null when there is no market copy to take them from. */
  private async wantedNow(): Promise<string[] | null> {
    const snapshot = await this.deps.snapshots.get();
    return snapshot ? this.config.wanted(snapshot.perps) : null;
  }

  /** The copy of the group: Redis's, or this process's when it is newer or Redis has none. */
  private async load(): Promise<StoredGroup<T> | null> {
    let stored: StoredGroup<T> | null = null;
    try {
      const raw = await this.deps.store.get(this.config.redisKey);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && 'series' in parsed && 'wanted' in parsed && 'at' in parsed) stored = parsed as StoredGroup<T>;
    } catch {
      stored = null;
    }
    if (stored && (!this.memory || stored.at >= this.memory.at)) this.memory = stored;
    return this.memory;
  }

  private async save(group: StoredGroup<T>, now: number): Promise<StoredGroup<T>> {
    const saved = { ...group, at: now };
    this.memory = saved;
    await this.deps.store.set(this.config.redisKey, JSON.stringify(saved), PERPS_SERIES_REDIS_TTL_S);
    return saved;
  }

  private async pass(firstWanted: string[]): Promise<void> {
    const startedAt = this.deps.now();
    const loaded = await this.load();
    let group: StoredGroup<T> = loaded ?? { at: 0, wanted: {}, series: {} };
    let wanted = firstWanted;
    const done = new Set<string>();
    const counts = { hypedexer: 0, hyperliquid: 0, empty: 0, failed: 0, dropped: 0, deferred: 0 };
    let failuresInARow = 0;
    /** Fixed when the burst starts, from the number of markets it has to read, so the pass lasts the same however it unfolds. */
    let burstSpacing: number | null = null;
    let lastError: string | null = null;
    let aborted = false;
    let changed = false;

    try {
      for (;;) {
        if (this.stopped) {
          aborted = true;
          break;
        }
        const now = this.deps.now();
        const plan = planPass(group, wanted, now);
        group = plan.group;
        if (plan.dropped.length > 0) {
          counts.dropped += plan.dropped.length;
          changed = true;
        }
        const due = plan.due.filter((id) => !done.has(id) && (this.skipUntil.get(id) ?? 0) <= now);
        const coin = due[0];
        if (coin === undefined) break;

        // The hourly burst is spread; a market with no line is not part of it.
        burstSpacing ??= spacingFor(due.length);
        const isNew = group.series[coin] === undefined;
        if (done.size > 0) await this.deps.sleep(isNew ? SERIES_NEW_SPACING_MS : burstSpacing);
        done.add(coin);
        try {
          const read = await this.config.read(coin, this.deps.now(), isNew);
          failuresInARow = 0;
          if (read) {
            group.series[coin] = read.line;
            counts[read.source]++;
            changed = true;
          } else {
            // Nothing upstream (a market with no trade yet): asked again at the next hour, not every minute.
            counts.empty++;
            this.skipUntil.set(coin, plan.due.length > 0 ? this.nextHour(now) : now);
          }
        } catch (error) {
          if (error instanceof SeriesDeferred) {
            // Not asked, not failed: left for the next tick.
            counts.deferred++;
            // A new market that finds no place does not hold back the lines that are due.
            if (isNew) continue;
            done.delete(coin);
            break;
          }
          counts.failed++;
          failuresInARow++;
          lastError = error instanceof Error ? error.message : String(error);
          this.skipUntil.set(coin, this.deps.now() + SERIES_FAILED_RETRY_MS);
          if (failuresInARow >= SERIES_MAX_CONSECUTIVE_FAILURES) {
            aborted = true;
            break;
          }
        }
        wanted = (await this.wantedNow()) ?? wanted;
      }
    } finally {
      const now = this.deps.now();
      if (changed || now - (loaded?.at ?? 0) >= SERIES_STAMP_EVERY_MS) await this.save(group, now);
      else this.memory = group;
      this.report(counts, aborted, lastError, startedAt, now);
    }
  }

  private nextHour(now: number): number {
    return Math.floor(now / SERIES_STEP_MS) * SERIES_STEP_MS + SERIES_STEP_MS;
  }

  private report(
    counts: { hypedexer: number; hyperliquid: number; empty: number; failed: number; dropped: number; deferred: number },
    aborted: boolean,
    lastError: string | null,
    startedAt: number,
    endedAt: number
  ): void {
    const read = counts.hypedexer + counts.hyperliquid;
    if (read + counts.empty + counts.failed + counts.dropped + counts.deferred === 0) return;
    const fields = { group: this.config.name, ...counts, ms: endedAt - startedAt };
    if (counts.failed > 0) {
      logDeduplicator.warn(aborted ? 'Perps series: pass ended early, the upstream keeps failing' : 'Perps series: some reads failed, their markets keep the last line', { ...fields, lastError });
    } else {
      logDeduplicator.info('Perps series: pass done', fields);
    }
  }
}

/**
 * The two loops of the Overview's lines, registered with the client
 * initializer (`startPolling` / `stopPolling`). `PERPS_SERIES_ENABLED=false`
 * switches them off: no read, the routes then have no line to serve.
 */
export class PerpsSeriesService {
  private static instance: PerpsSeriesService;

  private readonly loops: Array<SeriesLoop<PriceSeries> | SeriesLoop<FundingSeries>>;

  constructor(readers: SeriesReaders = seriesReaders(), deps?: SeriesLoopDeps) {
    this.loops = [
      new SeriesLoop<PriceSeries>(
        { name: 'price', redisKey: PERPS_SERIES_PRICE_KEY, lockKey: PERPS_SERIES_PRICE_LOCK, wanted: (perps) => wantedMarkets(perps).price, read: readers.price },
        deps
      ),
      new SeriesLoop<FundingSeries>(
        { name: 'funding', redisKey: PERPS_SERIES_FUNDING_KEY, lockKey: PERPS_SERIES_FUNDING_LOCK, wanted: (perps) => wantedMarkets(perps).funding, read: readers.funding },
        deps
      ),
    ];
  }

  public static getInstance(): PerpsSeriesService {
    if (!PerpsSeriesService.instance) PerpsSeriesService.instance = new PerpsSeriesService();
    return PerpsSeriesService.instance;
  }

  public startPolling(): void {
    if (!enabledUnlessFalseEnv('PERPS_SERIES_ENABLED')) {
      logDeduplicator.info('Perps series read disabled (PERPS_SERIES_ENABLED=false)');
      return;
    }
    for (const loop of this.loops) loop.start();
    logDeduplicator.info('Perps series read started', { everyS: SERIES_TICK_MS / 1000 });
  }

  public stopPolling(): void {
    for (const loop of this.loops) loop.stop();
  }
}
