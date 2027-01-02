import { HypeDexerInfoClient, viaInfoProxy } from '../../clients/hypedexer/rest/info/info.client';
import { HyperliquidBookClient } from '../../clients/hyperliquid/perp/perp.book.client';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import {
  LIQUIDITY_CALL_SPACING_MS,
  LIQUIDITY_FALLBACK_SPACING_MS,
  LIQUIDITY_FAILED_RETRY_MAX_MS,
  LIQUIDITY_FAILED_RETRY_MS,
  LIQUIDITY_LOCK,
  LIQUIDITY_LOCK_TTL_S,
  LIQUIDITY_MAX_CONSECUTIVE_FAILURES,
  LIQUIDITY_MAX_MARKETS_PER_PASS,
  LIQUIDITY_TICK_MS,
  PERPS_LIQUIDITY_SOURCE_ENV,
} from '../../constants/perps.liquidity';
import type { LiquidityBookGrain, LiquidityBookRow, LiquidityTierList } from '../../contracts/perps/liquidity';
import { PerpLiquidityHourlyRepository } from '../../repositories/prisma/perp-liquidity-hourly.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { enabledUnlessFalseEnv, infoSourceEnv } from '../../utils/env';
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
  /** One Hyperliquid `l2Book` call (weight 2): the exact book with no grain, an aggregated one with it. Throws on a failed call. */
  book: (coin: string, grain: LiquidityBookGrain) => Promise<unknown>;
  /**
   * The same call through the data indexer's `/info` relay (3 credits, no Hyperliquid weight, measured 2026-12-08), read
   * first when present; `book` is then its fallback, for the tier A markets only (see `readMarket`). Absent
   * (`PERPS_LIQUIDITY_SOURCE=hyperliquid`): Hyperliquid alone, as before the relay.
   */
  relayBook?: (coin: string, grain: LiquidityBookGrain) => Promise<unknown>;
  /** Whether Hyperliquid's weight minute has room (BK-L-28): checked before every Hyperliquid call, never before a relay call. */
  hasRoom: () => boolean;
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Whether the hourly read of the markets outside tier A is on. */
  restOn: () => boolean;
}

/** The loop's real dependencies. The relay read is wired unless `PERPS_LIQUIDITY_SOURCE=hyperliquid`. */
export const defaultLiquidityDeps = (): LiquidityLoopDeps => ({
  snapshots: PerpsSnapshotService.getInstance(),
  store: new RedisLiquidityStore(),
  repository: new PerpLiquidityHourlyRepository(),
  book: (coin, grain) => HyperliquidBookClient.getInstance().l2Book(coin, BOOK_PARAMS[grain]),
  relayBook: infoSourceEnv(PERPS_LIQUIDITY_SOURCE_ENV) === 'relay' ? (coin, grain) => HypeDexerInfoClient.getInstance().l2Book(coin, BOOK_PARAMS[grain]) : undefined,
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
  /** `l2Book` calls made, to either source. */
  calls: number;
  /** Of those, the calls sent to Hyperliquid (weight 2 each): the only ones that spend its weight. */
  hyperliquidCalls: number;
  failed: number;
  /** Markets outside tier A left for later because the relay failed and Hyperliquid is not read for them (the degraded mode). */
  skipped: number;
  /** A call not made because the weight minute was over the gate: the pass ended there. */
  gated: boolean;
  written: number;
}

type MarketResult = { kind: 'row'; row: LiquidityBookRow } | { kind: 'failed'; error: string } | { kind: 'gated' } | { kind: 'skipped' };

/** Why a call was not made, thrown inside the relay-first read so that it is not taken for a failed call. */
class CallNotMade extends Error {
  constructor(public readonly reason: 'gated' | 'skipped') {
    super(`l2Book call not made: ${reason}`);
    this.name = 'CallNotMade';
  }
}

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
  /** When the last call (to either source) was sent: the next one waits for the spacing from it. */
  private lastCallAt = Number.NEGATIVE_INFINITY;
  /** When the last Hyperliquid call was sent: the fallback's pace, which bounds the weight, counts from it. */
  private lastHyperliquidCallAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: LiquidityLoopDeps = defaultLiquidityDeps()) {}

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

  /** Waits until `at` (a time on the loop's clock) has passed. */
  private async waitUntil(at: number): Promise<void> {
    const wait = at - this.deps.now();
    if (wait > 0) await this.deps.sleep(wait);
  }

  /** Waits for the spacing since the last call, then looks at the gate. False: no room, nothing is sent. */
  private async clearToCall(): Promise<boolean> {
    await this.waitUntil(this.lastCallAt + LIQUIDITY_CALL_SPACING_MS);
    if (this.stopped || !this.deps.hasRoom()) return false;
    this.lastCallAt = this.deps.now();
    this.lastHyperliquidCallAt = this.lastCallAt;
    return true;
  }

  /** One book from Hyperliquid alone, as the loop read before the relay: the pace is the loop's own, the gate is asked before the call. */
  private async hyperliquidBook(id: string, grain: LiquidityBookGrain, counts: PassCounts): Promise<ParsedBook | 'gated' | string> {
    if (!(await this.clearToCall())) return 'gated';
    counts.calls++;
    counts.hyperliquidCalls++;
    try {
      return parseBook(await this.deps.book(id, grain)) ?? 'The answer is not a book';
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * One book through the relay first (`viaInfoProxy`: the `hypedexer-info` breaker, a fallback logged once per outage),
   * Hyperliquid when the relay fails or answers what is not a book. The degraded mode: Hyperliquid is read only for a
   * tier A market, at its own pace (`LIQUIDITY_FALLBACK_SPACING_MS`, at most 60 weight a minute) and behind the gate; a
   * market outside tier A is left for later (`CallNotMade('skipped')`) and its row goes stale with its own reason, so
   * the hourly pass never costs Hyperliquid weight.
   */
  private async relayFirstBook(relay: (coin: string, grain: LiquidityBookGrain) => Promise<unknown>, id: string, tier: 'A' | 'rest', grain: LiquidityBookGrain, counts: PassCounts): Promise<{ book: ParsedBook; relayed: boolean }> {
    await this.waitUntil(this.lastCallAt + LIQUIDITY_CALL_SPACING_MS);
    if (this.stopped) throw new CallNotMade('gated');
    const bookOf = (answer: unknown): ParsedBook => {
      const book = parseBook(answer);
      if (!book) throw new Error('The answer is not a book');
      return book;
    };
    return viaInfoProxy<{ book: ParsedBook; relayed: boolean }>(
      'l2Book',
      async () => {
        this.lastCallAt = this.deps.now();
        counts.calls++;
        return { book: bookOf(await relay(id, grain)), relayed: true };
      },
      async () => {
        if (tier !== 'A') throw new CallNotMade('skipped');
        await this.waitUntil(this.lastHyperliquidCallAt + LIQUIDITY_FALLBACK_SPACING_MS);
        if (this.stopped || !this.deps.hasRoom()) throw new CallNotMade('gated');
        this.lastCallAt = this.deps.now();
        this.lastHyperliquidCallAt = this.lastCallAt;
        counts.calls++;
        counts.hyperliquidCalls++;
        return { book: bookOf(await this.deps.book(id, grain)), relayed: false };
      }
    );
  }

  /** One market: its exact book, then the aggregated ones it needs. */
  private async readMarket(id: string, tier: 'A' | 'rest', counts: PassCounts): Promise<MarketResult> {
    const books: Partial<Record<LiquidityBookGrain, ParsedBook>> = {};
    // Every call of the read was the relay's: only then does the row say `hypedexer`.
    let allRelayed = true;
    const relay = this.deps.relayBook;
    const fetchOne = async (grain: LiquidityBookGrain): Promise<'ok' | 'gated' | 'skipped' | string> => {
      if (!relay) {
        const book = await this.hyperliquidBook(id, grain, counts);
        if (typeof book === 'string') return book;
        books[grain] = book;
        return 'ok';
      }
      try {
        const { book, relayed } = await this.relayFirstBook(relay, id, tier, grain, counts);
        books[grain] = book;
        allRelayed &&= relayed;
        return 'ok';
      } catch (error) {
        if (error instanceof CallNotMade) return error.reason;
        return error instanceof Error ? error.message : String(error);
      }
    };
    const exact = await fetchOne('default');
    if (exact === 'gated' || exact === 'skipped') return { kind: exact };
    if (exact !== 'ok' || !books.default) return { kind: 'failed', error: exact };
    for (const grain of extraGrains(books.default)) {
      const outcome = await fetchOne(grain);
      if (outcome === 'gated' || outcome === 'skipped') return { kind: outcome };
      if (outcome !== 'ok') return { kind: 'failed', error: outcome };
    }
    const row = marketLiquidity({ id, tier, books: books as MarketBooks, calls: Object.keys(books).length, readAt: this.deps.now() });
    return { kind: 'row', row: relay && allRelayed ? { ...row, source: 'hypedexer' } : row };
  }

  private async pass(snapshot: PerpsSnapshot): Promise<void> {
    const startedAt = this.deps.now();
    const counts: PassCounts = { reads: 0, calls: 0, hyperliquidCalls: 0, failed: 0, skipped: 0, gated: false, written: 0 };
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
      while (counts.reads + counts.failed + counts.skipped < LIQUIDITY_MAX_MARKETS_PER_PASS && !this.stopped) {
        const next = this.due(markets, tierA, this.deps.now());
        if (!next) break;
        const result = await this.readMarket(next.id, next.tier, counts);
        if (result.kind === 'gated') {
          counts.gated = true;
          break;
        }
        if (result.kind === 'skipped') {
          // Not a failure: the relay is down and the degraded mode does not read this market from Hyperliquid. It is looked at again after the failed-read delay.
          counts.skipped++;
          this.failedUntil.set(next.id, this.deps.now() + LIQUIDITY_FAILED_RETRY_MS);
          continue;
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
    if (counts.calls === 0 && counts.failed === 0 && counts.skipped === 0 && !counts.gated) return;
    // Only the calls sent to Hyperliquid spend its weight: the relay's cost credits, not weight.
    const fields = { ...counts, ms: this.deps.now() - startedAt, weight: counts.hyperliquidCalls * 2 };
    if (counts.skipped > 0) {
      logDeduplicator.warn('Perps liquidity: the relay is not answering, the markets outside tier A wait and the tier A ones are read from Hyperliquid at a bounded pace', fields);
    } else if (counts.failed > 0) {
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
