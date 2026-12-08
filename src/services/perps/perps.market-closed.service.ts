import {
  MARKET_CLOSED_CALL_SPACING_MS,
  MARKET_CLOSED_FAILED_RETRY_MAX_MS,
  MARKET_CLOSED_FAILED_RETRY_MS,
  MARKET_CLOSED_KEEP_S,
  MARKET_CLOSED_LOCK,
  MARKET_CLOSED_LOCK_TTL_S,
  MARKET_CLOSED_MAX_CONSECUTIVE_FAILURES,
  MARKET_CLOSED_MAX_PER_PASS,
  MARKET_CLOSED_TICK_MS,
  marketClosedKey,
} from '../../constants/perps.market';
import { HypeDexerCompletedTradesClient } from '../../clients/hypedexer/rest/completed-trades/completed-trades.client';
import { marketClosedCopySchema, type MarketClosedCopy } from '../../contracts/perps/market';
import { redisService } from '../../core/redis.service';
import { withDistributedLock } from '../../utils/distributedLock';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { snapshotUnfitReason } from './perps.history';
import { marketClosedSummary, nextDueMarket } from './perps.market-closed';
import { marketClosedEnabled } from './perps.market.switches';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** What the loop and the answer read and write of the kept summaries. Every one has the Redis implementation below; the tests give a fake. */
export interface MarketClosedStore {
  /** The kept summary of each market in `ids`, by id; a market with none (or an unreadable one) is absent. */
  readMany(ids: readonly string[]): Promise<Map<string, MarketClosedCopy>>;
  read(id: string): Promise<MarketClosedCopy | null>;
  write(copy: MarketClosedCopy): Promise<void>;
}

/** One Redis key a market, kept a day: the provider or the loop being down shows the last read with its time. */
export class RedisMarketClosedStore implements MarketClosedStore {
  public async readMany(ids: readonly string[]): Promise<Map<string, MarketClosedCopy>> {
    const copies = new Map<string, MarketClosedCopy>();
    if (ids.length === 0) return copies;
    const raws = await redisService.mget(ids.map(marketClosedKey));
    if (!raws) return copies;
    ids.forEach((id, index) => {
      const raw = raws[index];
      const copy = raw === null || raw === undefined ? null : parse(raw);
      if (copy && copy.market === id) copies.set(id, copy);
    });
    return copies;
  }

  public async read(id: string): Promise<MarketClosedCopy | null> {
    const raw = await redisService.get(marketClosedKey(id));
    const copy = raw === null ? null : parse(raw);
    return copy && copy.market === id ? copy : null;
  }

  public async write(copy: MarketClosedCopy): Promise<void> {
    await redisService.set(marketClosedKey(copy.market), JSON.stringify(copy), MARKET_CLOSED_KEEP_S);
  }
}

function parse(raw: string): MarketClosedCopy | null {
  try {
    const parsed = marketClosedCopySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** What the loop leans on. Every one has a default; the tests give fakes. */
export interface MarketClosedDeps {
  snapshots: { get(): Promise<PerpsSnapshot | null> };
  store: MarketClosedStore;
  /** One summary call for one market (3 credits by the billing rule). Throws on a failed call. */
  summary: (market: string) => Promise<unknown>;
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Whether the loop is switched on. Read on every tick, so a test (or an operator) can flip it. */
  enabled: () => boolean;
}

const defaultDeps = (): MarketClosedDeps => ({
  snapshots: PerpsSnapshotService.getInstance(),
  store: new RedisMarketClosedStore(),
  summary: (market) => HypeDexerCompletedTradesClient.getInstance().getSummary({ coin: market }),
  lock: withDistributedLock,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  enabled: marketClosedEnabled,
});

/** What one pass did, for its log line. */
interface PassCounts {
  reads: number;
  failed: number;
}

/**
 * The closed-trades loop of the market page (R-M1): the provider's completed-trades summary of each market over all
 * time, read once in two hours. OFF by default (`PERPS_MARKET_CLOSED_ENABLED=true` turns it on): 365 markets every two
 * hours at 3 credits is 13,140 credits a day by the billing rule, a spend nobody has approved. Off, the tick returns
 * before anything else: no snapshot read, no lock, no Redis read, no call.
 *
 * - Every minute a tick works out, from what this process knows, whether a market is due (the one read longest ago,
 *   once two hours have passed). Nothing due ends the tick with no lock and no call. Otherwise, under a lock one
 *   instance holds, the pass reads the kept summaries (so a restart or a change of instance never replays a market
 *   that is not due), then reads market after market.
 * - Calls are made one at a time, at least a second apart, and a pass reads at most six markets, then lets the lock
 *   go: a cold start spreads its 365 reads over an hour, the steady state is three a minute.
 * - A failed market is left alone ten minutes, doubled for each failure in a row up to two hours, and keeps its last
 *   summary (which turns `stale` once it is three periods old); three failures in a row end the pass.
 * - A snapshot that is not whole is not read: its market list lacks the markets of the missing source, so the loop
 *   would work on part of the list and say nothing of the rest.
 */
export class MarketClosedLoop {
  private running = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  /** The last time each market was read, as this process knows it (hydrated from the kept summaries by a pass). */
  private readonly readAt = new Map<string, number>();
  private hydrated = false;
  private readonly failedUntil = new Map<string, number>();
  private readonly failures = new Map<string, number>();
  private lastCallAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: MarketClosedDeps = defaultDeps()) {}

  public start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), MARKET_CLOSED_TICK_MS);
    this.timer.unref?.();
  }

  public stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at what is due. Public for the tests; never throws, and never overlaps a pass of this process. */
  public async tick(): Promise<void> {
    if (!this.deps.enabled()) return;
    if (this.running) return;
    this.running = true;
    try {
      const snapshot = await this.deps.snapshots.get();
      if (!snapshot || snapshotUnfitReason(snapshot) !== null) return;
      const markets = marketsOf(snapshot);
      if (this.hydrated && this.next(markets) === null) return;
      await this.deps.lock(MARKET_CLOSED_LOCK, MARKET_CLOSED_LOCK_TTL_S, () => this.pass(markets), { renew: true });
    } catch (error) {
      logDeduplicator.error('Perps market closed trades: a pass failed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.running = false;
    }
  }

  private next(markets: readonly string[]): string | null {
    return nextDueMarket({ markets, readAt: this.readAt, failedUntil: this.failedUntil, now: this.deps.now() });
  }

  /** Waits for the spacing since the last call. False: the loop was stopped while waiting. */
  private async clearToCall(): Promise<boolean> {
    const wait = this.lastCallAt + MARKET_CLOSED_CALL_SPACING_MS - this.deps.now();
    if (wait > 0) await this.deps.sleep(wait);
    if (this.stopped || !this.deps.enabled()) return false;
    this.lastCallAt = this.deps.now();
    return true;
  }

  private async pass(markets: readonly string[]): Promise<void> {
    const startedAt = this.deps.now();
    const counts: PassCounts = { reads: 0, failed: 0 };
    let consecutive = 0;
    let lastError: string | null = null;
    try {
      // What other instances (or this one before a restart) have read already: a market read lately is not due.
      for (const [id, copy] of await this.deps.store.readMany(markets)) this.readAt.set(id, Math.max(this.readAt.get(id) ?? 0, copy.readAt));
      this.hydrated = true;
      while (counts.reads + counts.failed < MARKET_CLOSED_MAX_PER_PASS && !this.stopped) {
        const id = this.next(markets);
        if (id === null) break;
        if (!(await this.clearToCall())) break;
        try {
          const summary = marketClosedSummary(await this.deps.summary(id));
          if (!summary) throw new Error('The answer is not a usable summary');
          const copy: MarketClosedCopy = { market: id, readAt: this.deps.now(), summary };
          this.readAt.set(id, copy.readAt);
          this.failures.delete(id);
          this.failedUntil.delete(id);
          consecutive = 0;
          counts.reads++;
          await this.keep(copy);
        } catch (error) {
          counts.failed++;
          consecutive++;
          lastError = error instanceof Error ? error.message : String(error);
          const times = (this.failures.get(id) ?? 0) + 1;
          this.failures.set(id, times);
          this.failedUntil.set(id, this.deps.now() + Math.min(MARKET_CLOSED_FAILED_RETRY_MS * 2 ** (times - 1), MARKET_CLOSED_FAILED_RETRY_MAX_MS));
          if (consecutive >= MARKET_CLOSED_MAX_CONSECUTIVE_FAILURES) break;
        }
      }
    } catch (error) {
      counts.failed++;
      lastError = error instanceof Error ? error.message : String(error);
    } finally {
      this.report(counts, consecutive >= MARKET_CLOSED_MAX_CONSECUTIVE_FAILURES, lastError, startedAt);
    }
  }

  /** Keeps a read in Redis. A failure is logged, never ends the pass (the market is then read again at its next turn). */
  private async keep(copy: MarketClosedCopy): Promise<void> {
    try {
      await this.deps.store.write(copy);
    } catch (error) {
      logDeduplicator.warn('Perps market closed trades: a read could not be kept', { market: copy.market, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private report(counts: PassCounts, aborted: boolean, lastError: string | null, startedAt: number): void {
    if (counts.reads === 0 && counts.failed === 0) return;
    const fields = { ...counts, ms: this.deps.now() - startedAt, credits: (counts.reads + counts.failed) * 3 };
    if (counts.failed > 0) {
      logDeduplicator.warn(aborted ? 'Perps market closed trades: pass ended early, the provider keeps failing' : 'Perps market closed trades: some reads failed, they are retried', { ...fields, lastError });
    } else {
      logDeduplicator.info('Perps market closed trades: pass done', fields);
    }
  }
}

/** The tradable markets, largest 24 h volume first (so a cold start fills the busy markets first), the rest by id. */
export function marketsOf(snapshot: PerpsSnapshot): string[] {
  return [...snapshot.perps.rows]
    .sort((a, b) => (b.volume24hUsd ?? -1) - (a.volume24hUsd ?? -1) || a.id.localeCompare(b.id))
    .map((row) => row.id);
}

/**
 * The closed-trades loop of the market page, registered with the client initializer (`startPolling` / `stopPolling`).
 * Starts only with `PERPS_MARKET_CLOSED_ENABLED=true` (and the page on); off by default, it makes no call.
 */
export class PerpsMarketClosedService {
  private static instance: PerpsMarketClosedService;

  private loop: MarketClosedLoop | null = null;

  constructor(private readonly deps?: MarketClosedDeps) {}

  public static getInstance(): PerpsMarketClosedService {
    if (!PerpsMarketClosedService.instance) PerpsMarketClosedService.instance = new PerpsMarketClosedService();
    return PerpsMarketClosedService.instance;
  }

  public startPolling(): void {
    if (!marketClosedEnabled()) {
      logDeduplicator.info('Perps market closed trades off (set PERPS_MARKET_CLOSED_ENABLED=true to read them; about 13,100 credits a day)');
      return;
    }
    this.loop ??= new MarketClosedLoop(this.deps);
    this.loop.start();
    logDeduplicator.info('Perps market closed trades started', { everyMin: MARKET_CLOSED_TICK_MS / 60_000, maxPerPass: MARKET_CLOSED_MAX_PER_PASS });
  }

  public stopPolling(): void {
    this.loop?.stop();
  }
}
