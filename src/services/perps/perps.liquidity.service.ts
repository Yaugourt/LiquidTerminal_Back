import { HyperliquidBookClient } from '../../clients/hyperliquid/perp/perp.book.client';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import {
  LIQUIDITY_CALL_SPACING_MS,
  LIQUIDITY_FAILED_RETRY_MAX_MS,
  LIQUIDITY_FAILED_RETRY_MS,
  LIQUIDITY_LOCK,
  LIQUIDITY_LOCK_TTL_S,
  LIQUIDITY_MAX_CONSECUTIVE_FAILURES,
  LIQUIDITY_MAX_MARKETS_PER_PASS,
  LIQUIDITY_TICK_MS,
} from '../../constants/perps.liquidity';
import type { LiquidityBookGrain, LiquidityBookRow, LiquidityTierList } from '../../contracts/perps/liquidity';
import { PerpLiquidityHourlyRepository } from '../../repositories/prisma/perp-liquidity-hourly.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { BOOK_PARAMS, extraGrains, marketLiquidity, parseBook, type MarketBooks, type ParsedBook } from './perps.liquidity-books';
import { effectiveTier, hourSampleOf, nextDue, resolveTierList, shouldWrite } from './perps.liquidity';
import { RedisLiquidityStore, type LiquidityStore } from './perps.liquidity.store';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** What the loop leans on. Every one has a default; the tests give fakes. */
export interface LiquidityLoopDeps {
  snapshots: { get(): Promise<PerpsSnapshot | null> };
  store: LiquidityStore;
  repository: Pick<PerpLiquidityHourlyRepository, 'upsertBooks'>;
  /** One `l2Book` call (weight 2): the exact book with no grain, an aggregated one with it. Throws on a failed call. */
  book: (coin: string, grain: LiquidityBookGrain) => Promise<unknown>;
  /** Whether Hyperliquid's weight minute has room (BK-L-28): checked before every call. */
  hasRoom: () => boolean;
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Whether the hourly read of the markets outside tier A is on. */
  restOn: () => boolean;
}

const defaultDeps = (): LiquidityLoopDeps => ({
  snapshots: PerpsSnapshotService.getInstance(),
  store: new RedisLiquidityStore(),
  repository: new PerpLiquidityHourlyRepository(),
  book: (coin, grain) => HyperliquidBookClient.getInstance().l2Book(coin, BOOK_PARAMS[grain]),
  hasRoom: hyperliquidHasRoom,
  lock: withDistributedLock,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  restOn: () => PerpsLiquidityService.restEnabled(),
});

/** What one pass did, for its log line. */
interface PassCounts {
  /** Markets read and stored. */
  reads: number;
  /** `l2Book` calls made (weight 2 each). */
  calls: number;
  failed: number;
  /** A call not made because the weight minute was over the gate: the pass ended there. */
  gated: boolean;
  written: number;
}

type MarketResult = { kind: 'row'; row: LiquidityBookRow } | { kind: 'failed'; error: string } | { kind: 'gated' };

/**
 * The books loop of the Liquidity tab (R-L1 for tier A every 5 minutes, R-L2 for every other market every hour).
 *
 * - Every 15 seconds a tick works out, from what this process knows, whether any market is due (`nextDue`: the
 *   period of its tier passed since its last read; tier A first, then the longest unread). Nothing due ends the tick
 *   with no lock and no call. Otherwise, under a lock one instance holds, the pass reads the kept rows (so a restart
 *   or a change of instance never replays a market that is not due), then reads market after market.
 * - A market is read with one to three `l2Book` calls: the exact book, then (`extraGrains`) the aggregated ones its
 *   bands need. Calls are made one at a time, at least one second apart, whatever the tier, so a pass is spread
 *   (2 weight a second at most) and never bursts.
 * - Before every call the weight gate (`hyperliquidHasRoom`, 800, BK-L-28) is looked at: over it, the pass makes no
 *   further call and ends; the market in hand is not stored (a half read would put empty bands in the table) and is
 *   read again from its first call by a later tick.
 * - A pass reads at most 60 markets, then lets go of the lock: the next tick takes the next ones. A failed market
 *   is left alone 3 minutes, doubled for each failure in a row up to an hour; five failures in a row end the pass.
 * - A read is kept in Redis (one key a market, a day) and written to `perp_liquidity_hourly` by `shouldWrite`.
 * - Never started by a request, and never started unless `PERPS_LIQUIDITY_ENABLED` is not `false`.
 */
export class LiquidityBooksLoop {
  private running = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  /** The last time each market was read, as this process knows it (hydrated from the kept rows by a pass). */
  private readonly readAt = new Map<string, number>();
  private hydrated = false;
  private heldTier: LiquidityTierList | null = null;
  /** Markets whose last read failed, with the time they may be tried again, and how many times in a row. */
  private readonly failedUntil = new Map<string, number>();
  private readonly failures = new Map<string, number>();
  /** The time of the read of each market's last write to the hourly table. */
  private readonly lastWritten = new Map<string, number>();
  /** When the last call was sent: the next one waits for the spacing from it. */
  private lastCallAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: LiquidityLoopDeps = defaultDeps()) {}

  public start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), LIQUIDITY_TICK_MS);
    this.timer.unref?.();
  }

  public stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at what is due. Public for the tests; never throws, and never overlaps a pass of this process. */
  public async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const snapshot = await this.deps.snapshots.get();
      if (!snapshot) return;
      if (this.hydrated && !this.somethingDue(snapshot)) return;
      await this.deps.lock(LIQUIDITY_LOCK, LIQUIDITY_LOCK_TTL_S, () => this.pass(snapshot), { renew: true });
    } catch (error) {
      logDeduplicator.error('Perps liquidity: a pass failed', { error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.running = false;
    }
  }

  /** Whether this process, from what it knows, has a market due. A tier list it cannot vouch for for today counts as due (the pass makes it). */
  private somethingDue(snapshot: PerpsSnapshot): boolean {
    const now = this.deps.now();
    const rows = snapshot.perps.rows;
    const resolved = this.heldTier ? resolveTierList(rows, this.heldTier, now) : null;
    if (!resolved || resolved.changed) return true;
    return this.due(rows.map((row) => row.id), new Set(effectiveTier(resolved.list, rows)), now) !== null;
  }

  private due(markets: readonly string[], tierA: ReadonlySet<string>, now: number) {
    return nextDue({ markets, tierA, readAt: this.readAt, failedUntil: this.failedUntil, includeRest: this.deps.restOn(), now });
  }

  /** Waits for the spacing since the last call, then looks at the gate. False: no room, nothing is sent. */
  private async clearToCall(): Promise<boolean> {
    const wait = this.lastCallAt + LIQUIDITY_CALL_SPACING_MS - this.deps.now();
    if (wait > 0) await this.deps.sleep(wait);
    if (this.stopped || !this.deps.hasRoom()) return false;
    this.lastCallAt = this.deps.now();
    return true;
  }

  /** One market: its exact book, then the aggregated ones it needs. */
  private async readMarket(id: string, tier: 'A' | 'rest', counts: PassCounts): Promise<MarketResult> {
    const books: Partial<Record<LiquidityBookGrain, ParsedBook>> = {};
    const fetchOne = async (grain: LiquidityBookGrain): Promise<'ok' | 'gated' | string> => {
      if (!(await this.clearToCall())) return 'gated';
      counts.calls++;
      try {
        const book = parseBook(await this.deps.book(id, grain));
        if (!book) return 'The answer is not a book';
        books[grain] = book;
        return 'ok';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    const exact = await fetchOne('default');
    if (exact === 'gated') return { kind: 'gated' };
    if (exact !== 'ok' || !books.default) return { kind: 'failed', error: exact };
    for (const grain of extraGrains(books.default)) {
      const outcome = await fetchOne(grain);
      if (outcome === 'gated') return { kind: 'gated' };
      if (outcome !== 'ok') return { kind: 'failed', error: outcome };
    }
    const row = marketLiquidity({ id, tier, books: books as MarketBooks, calls: Object.keys(books).length, readAt: this.deps.now() });
    return { kind: 'row', row };
  }

  private async pass(snapshot: PerpsSnapshot): Promise<void> {
    const startedAt = this.deps.now();
    const counts: PassCounts = { reads: 0, calls: 0, failed: 0, gated: false, written: 0 };
    const rows = snapshot.perps.rows;
    const markets = rows.map((row) => row.id);
    let consecutive = 0;
    let lastError: string | null = null;
    try {
      // What other instances (or this one before a restart) have read already: a market read lately is not due.
      for (const [id, row] of await this.deps.store.readRows(markets)) this.readAt.set(id, Math.max(this.readAt.get(id) ?? 0, row.readAt));
      this.hydrated = true;
      const resolved = resolveTierList(rows, await this.deps.store.readTier(), startedAt);
      if (resolved.changed) await this.deps.store.writeTier(resolved.list);
      this.heldTier = resolved.list;
      const tierA = new Set(effectiveTier(resolved.list, rows));
      while (counts.reads + counts.failed < LIQUIDITY_MAX_MARKETS_PER_PASS && !this.stopped) {
        const next = this.due(markets, tierA, this.deps.now());
        if (!next) break;
        const result = await this.readMarket(next.id, next.tier, counts);
        if (result.kind === 'gated') {
          counts.gated = true;
          break;
        }
        if (result.kind === 'failed') {
          counts.failed++;
          consecutive++;
          lastError = result.error;
          const times = (this.failures.get(next.id) ?? 0) + 1;
          this.failures.set(next.id, times);
          this.failedUntil.set(next.id, this.deps.now() + Math.min(LIQUIDITY_FAILED_RETRY_MS * 2 ** (times - 1), LIQUIDITY_FAILED_RETRY_MAX_MS));
          if (consecutive >= LIQUIDITY_MAX_CONSECUTIVE_FAILURES) break;
          continue;
        }
        consecutive = 0;
        this.failures.delete(next.id);
        this.failedUntil.delete(next.id);
        this.readAt.set(next.id, result.row.readAt);
        counts.reads++;
        counts.written += await this.keep(result.row);
      }
    } catch (error) {
      counts.failed++;
      lastError = error instanceof Error ? error.message : String(error);
    } finally {
      this.report(counts, consecutive >= LIQUIDITY_MAX_CONSECUTIVE_FAILURES, lastError, startedAt);
    }
  }

  /** Keeps a read in Redis and, when `shouldWrite` says so, in the hourly table. A failure of either is logged, never ends the pass. */
  private async keep(row: LiquidityBookRow): Promise<number> {
    try {
      await this.deps.store.writeRow(row);
    } catch (error) {
      logDeduplicator.warn('Perps liquidity: a read could not be kept', { market: row.id, error: error instanceof Error ? error.message : String(error) });
    }
    const sample = hourSampleOf(row);
    if (!sample || !shouldWrite(this.lastWritten.get(row.id), row.readAt)) return 0;
    try {
      const stored = await this.deps.repository.upsertBooks([sample]);
      this.lastWritten.set(row.id, row.readAt);
      return stored;
    } catch (error) {
      logDeduplicator.warn('Perps liquidity: a read could not be written to the hourly table', { market: row.id, error: error instanceof Error ? error.message : String(error) });
      return 0;
    }
  }

  private report(counts: PassCounts, aborted: boolean, lastError: string | null, startedAt: number): void {
    if (counts.calls === 0 && counts.failed === 0 && !counts.gated) return;
    const fields = { ...counts, ms: this.deps.now() - startedAt, weight: counts.calls * 2 };
    if (counts.failed > 0) {
      logDeduplicator.warn(aborted ? 'Perps liquidity: pass ended early, Hyperliquid keeps failing' : 'Perps liquidity: some reads failed, they are retried', { ...fields, lastError });
    } else if (counts.gated) {
      logDeduplicator.info('Perps liquidity: pass stopped, the Hyperliquid weight is over the gate; the next tick resumes', fields);
    } else {
      logDeduplicator.info('Perps liquidity: pass done', fields);
    }
  }
}

/**
 * The books loop of the Liquidity tab, registered with the client initializer (`startPolling` / `stopPolling`).
 * `PERPS_LIQUIDITY_ENABLED=false` turns the whole page off (no loop, no call); `PERPS_LIQUIDITY_ALL_MARKETS_ENABLED=false`
 * turns off the hourly read of the markets outside tier A alone.
 */
export class PerpsLiquidityService {
  private static instance: PerpsLiquidityService;

  private loop: LiquidityBooksLoop | null = null;

  constructor(private readonly deps?: LiquidityLoopDeps) {}

  public static getInstance(): PerpsLiquidityService {
    if (!PerpsLiquidityService.instance) PerpsLiquidityService.instance = new PerpsLiquidityService();
    return PerpsLiquidityService.instance;
  }

  /** The page, its loop, its routes and its retention. */
  public static enabled(): boolean {
    return enabledUnlessFalseEnv('PERPS_LIQUIDITY_ENABLED');
  }

  /** The hourly read of the markets outside tier A (R-L2). Off when the page is. */
  public static restEnabled(): boolean {
    return PerpsLiquidityService.enabled() && enabledUnlessFalseEnv('PERPS_LIQUIDITY_ALL_MARKETS_ENABLED');
  }

  public startPolling(): void {
    if (!PerpsLiquidityService.enabled()) {
      logDeduplicator.info('Perps liquidity disabled (PERPS_LIQUIDITY_ENABLED=false)');
      return;
    }
    this.loop ??= new LiquidityBooksLoop(this.deps);
    this.loop.start();
    logDeduplicator.info('Perps liquidity books started', { tickS: LIQUIDITY_TICK_MS / 1000, allMarkets: PerpsLiquidityService.restEnabled() });
  }

  public stopPolling(): void {
    this.loop?.stop();
  }
}
