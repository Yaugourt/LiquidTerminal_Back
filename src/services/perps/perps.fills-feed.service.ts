import {
  ORDER_FLOW_COPY_EVERY_MS,
  ORDER_FLOW_COPY_REDIS_TTL_S,
  ORDER_FLOW_COPY_ROW_CAP,
  ORDER_FLOW_FEED_STALE_AFTER_MS,
  ORDER_FLOW_FILLS_KEY,
  ORDER_FLOW_FLOORS_USD,
  ORDER_FLOW_GAP_FILL_LIMIT,
  ORDER_FLOW_GAP_FILL_MIN_INTERVAL_MS,
  ORDER_FLOW_LARGE_FLOOR_USD,
  ORDER_FLOW_RING_KEEP_MS,
} from '../../constants/perps.order-flow';
import { fillsCopySchema, type FillsCopy } from '../../contracts/perps/order-flow';
import { HypeDexerLiveDataWSClient } from '../../clients/hypedexer/websocket/live-data.ws.client';
import { redisService } from '../../core/redis.service';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { IndexerFillsService } from '../indexer/indexer-fills.service';
import type { FeedState } from './perps.fills-fold';
import { LargeFillsRing, type SpanGroup } from './perps.fills-ring';
import { tradesFromRestFills } from './perps.fills-rest';

const CONTEXT = 'PerpsFillsFeed';

/** The part of the HypeDexer live-data client the feed uses (the TWAP book uses the same one). */
export type FillsFeedClient = Pick<HypeDexerLiveDataWSClient, 'start' | 'stop' | 'onFill' | 'onConnectionChange' | 'getConnection'>;

/** What the feed leans on. Every one has a default; the tests give fakes. */
export interface FillsFeedDeps {
  client: FillsFeedClient;
  ring: LargeFillsRing;
  /** One page of the provider's fills list (newest first), as it answers it. */
  fetchFills(params: { size_usd: number; limit: number }): Promise<unknown>;
  store: { get(key: string): Promise<string | null>; set(key: string, value: string, ttlS: number): Promise<void> };
  now(): number;
}

const defaultDeps = (): FillsFeedDeps => ({
  client: HypeDexerLiveDataWSClient.getInstance(),
  ring: new LargeFillsRing(),
  fetchFills: (params) => IndexerFillsService.getInstance().getFills(params),
  store: { get: (key) => redisService.get(key), set: (key, value, ttlS) => redisService.set(key, value, ttlS) },
  now: Date.now,
});

/** The rows of a page of the list, whether the provider's answer is a bare array or an envelope with a `data` array. */
function rowsOf(answer: unknown): unknown[] {
  if (Array.isArray(answer)) return answer;
  const data = typeof answer === 'object' && answer !== null ? (answer as { data?: unknown }).data : undefined;
  return Array.isArray(data) ? data : [];
}

/**
 * Keeps the ring of large trades (R-OF1) from the HypeDexer live fills socket, which the live TWAP book and the
 * Telegram fill alerts share (the client is reference-counted: this adds no socket and no subscription).
 *
 * Everything it does besides the cheap per-frame offer runs off the frame: the gap-fill after a (re)connection,
 * the Redis copy of the large classes, the restore at boot. A failure anywhere here is logged once and never
 * reaches the live TWAP book: the client calls each consumer in its own try/catch, and this class catches again.
 *
 * The gap-fill reads two pages of 200 fills (the smallest floor, and the large floor), each 22 credits by the
 * `2 + ceil(rows / 10)` rule, at most every 10 minutes whatever the socket does.
 */
export class PerpsFillsFeedService {
  private static instance: PerpsFillsFeedService;

  private readonly overrides: Partial<FillsFeedDeps>;
  private resolved: FillsFeedDeps | null = null;

  private started = false;
  private unsubscribes: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;
  private startedAt = 0;
  private downSinceMs: number | null = null;
  private lastGapFillAt = 0;
  private gapFilling = false;
  private gapFillQueued = false;
  private lastCopyAt = 0;
  private copying = false;
  private failures = new Set<string>();
  /** Bumped at every start and stop: work of an older epoch is dropped. */
  private epoch = 0;

  constructor(overrides: Partial<FillsFeedDeps> = {}) {
    this.overrides = overrides;
  }

  public static getInstance(): PerpsFillsFeedService {
    if (!PerpsFillsFeedService.instance) PerpsFillsFeedService.instance = new PerpsFillsFeedService();
    return PerpsFillsFeedService.instance;
  }

  /** `PERPS_ORDER_FLOW_ENABLED=false` switches the ring, its copies and the route off. */
  public static enabled(): boolean {
    return enabledUnlessFalseEnv('PERPS_ORDER_FLOW_ENABLED');
  }

  private deps(): FillsFeedDeps {
    if (!this.resolved) this.resolved = { ...defaultDeps(), ...this.overrides };
    return this.resolved;
  }

  public get ring(): LargeFillsRing {
    return this.deps().ring;
  }

  public isStarted(): boolean {
    return this.started;
  }

  /** What the fold needs to say whether the feed is up and since when it is not. */
  public feedState(): FeedState {
    const connected = this.started && this.ring.isConnected();
    return { connected, downSinceMs: connected ? null : this.downSinceMs };
  }

  /** The feed has been down longer than the limit (or never connected since the start). */
  public downTooLong(now: number): boolean {
    if (!this.started) return false;
    const state = this.feedState();
    return !state.connected && now - (this.downSinceMs ?? this.startedAt) > ORDER_FLOW_FEED_STALE_AFTER_MS;
  }


  /* ---- Lifecycle ---- */

  /** Follows the shared client and restores the Redis copy. Idempotent; a failure to start leaves the ring empty and the page saying so. */
  public start(): void {
    if (this.started || !PerpsFillsFeedService.enabled()) return;
    const deps = this.deps();
    this.started = true;
    this.epoch++;
    this.startedAt = deps.now();
    const epoch = this.epoch;

    this.unsubscribes = [
      // The hot path, called for every frame: no closure, no allocation here, one comparison per fill inside the ring.
      // A throw is contained here and logged once (until the next connection), never passed on to the client.
      deps.client.onFill((fills) => {
        try {
          deps.ring.offer(fills);
        } catch (error) {
          this.report('fills', error);
        }
      }),
      deps.client.onConnectionChange((connected, at) => this.guard('connection', () => this.handleConnection(connected, at))),
    ];
    try {
      deps.client.start();
    } catch (error) {
      this.report('start', error);
    }
    // The socket may be open already (another consumer started it): the ring has seen nothing before this point.
    const connection = deps.client.getConnection();
    if (connection.connected) this.guard('connection', () => this.handleConnection(true, Math.max(connection.at ?? 0, this.startedAt)));

    void this.restore(epoch);
    this.timer = setInterval(() => this.guard('tick', () => this.tick()), 60_000);
    this.timer.unref?.();
    logDeduplicator.info(`${CONTEXT}: Started`);
  }

  public stop(): void {
    if (!this.started) return;
    this.started = false;
    this.epoch++;
    for (const unsubscribe of this.unsubscribes) unsubscribe();
    this.unsubscribes = [];
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try {
      this.deps().client.stop();
    } catch (error) {
      this.report('stop', error);
    }
    this.ring.markDisconnected(this.deps().now());
    logDeduplicator.info(`${CONTEXT}: Stopped`);
  }

  /** Runs `work`, never lets it throw: one log line per kind of failure until it works again. */
  private guard(what: string, work: () => void): void {
    try {
      work();
      if (this.failures.delete(what)) logDeduplicator.info(`${CONTEXT}: ${what} works again`);
    } catch (error) {
      this.report(what, error);
    }
  }

  private report(what: string, error: unknown): void {
    if (this.failures.has(what)) return;
    this.failures.add(what);
    logDeduplicator.error(`${CONTEXT}: ${what} failed, the live TWAP book is not affected`, { error: error instanceof Error ? error.message : String(error) });
  }

  private handleConnection(connected: boolean, at: number): void {
    // A ring that failed on frames gets one new log line after each reconnection, not one per frame.
    this.failures.delete('fills');
    if (connected) {
      this.downSinceMs = null;
      this.ring.markConnected(at);
      void this.gapFill();
    } else {
      this.downSinceMs = at;
      this.ring.markDisconnected(at);
    }
  }

  /* ---- Gap-fill ---- */

  /**
   * Two pages of the provider's list, newest first: the smallest floor (reaches a few minutes back: 14 minutes on the
   * recorded page) and the large floor (over an hour back: 77 minutes). Merged into the ring, and each page's reach
   * (back to its oldest row) joins the span of its group.
   * At most every 10 minutes; a call inside that time is made once the time is over if the feed is still connected.
   */
  public async gapFill(): Promise<void> {
    const deps = this.deps();
    const epoch = this.epoch;
    if (this.gapFilling) return;
    const wait = this.lastGapFillAt + ORDER_FLOW_GAP_FILL_MIN_INTERVAL_MS - deps.now();
    if (wait > 0) {
      this.gapFillQueued = true;
      return;
    }
    this.gapFilling = true;
    this.gapFillQueued = false;
    this.lastGapFillAt = deps.now();
    try {
      for (const floor of [ORDER_FLOW_FLOORS_USD[0], ORDER_FLOW_LARGE_FLOOR_USD]) {
        const group: SpanGroup = floor === ORDER_FLOW_FLOORS_USD[0] ? 'small' : 'large';
        const rows = rowsOf(await deps.fetchFills({ size_usd: floor, limit: ORDER_FLOW_GAP_FILL_LIMIT }));
        if (epoch !== this.epoch) return;
        const page = tradesFromRestFills(rows);
        this.ring.merge(page.trades.filter((trade) => trade.notionalUsd >= floor));
        // The page holds every trade of its floor after its oldest row, whether the limit cut it (a full page) or the
        // provider's own scan did: the recorded 500,000 page was 54 rows, not 200, and started 77 minutes back, the same
        // moment as the 1,000,000 page. A short page therefore says nothing about the day before its oldest row, and an
        // empty one says nothing at all (the span stays where it is).
        if (page.oldestMs === null) continue;
        const reach = Math.max(page.oldestMs + 1, deps.now() - ORDER_FLOW_RING_KEEP_MS);
        this.ring.extendSpan(group, reach);
      }
      this.failures.delete('gap-fill');
    } catch (error) {
      // The span stays as it was: the page then says the window is partial, which is true.
      this.report('gap-fill', error);
    } finally {
      this.gapFilling = false;
    }
  }

  /* ---- Redis copy ---- */

  private async restore(epoch: number): Promise<void> {
    const deps = this.deps();
    try {
      const raw = await deps.store.get(ORDER_FLOW_FILLS_KEY);
      if (!raw || epoch !== this.epoch) return;
      const parsed = fillsCopySchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        logDeduplicator.warn(`${CONTEXT}: the copy in Redis is not what this version writes, ignored`);
        return;
      }
      this.ring.restore(parsed.data.trades, parsed.data.sinceMs, parsed.data.savedAt);
      logDeduplicator.info(`${CONTEXT}: restored the copy of the large trades`, { trades: parsed.data.trades.length });
    } catch (error) {
      this.report('restore', error);
    }
  }

  /** The large classes (trades of $500,000 and more), newest first, with the start of the span they hold in full. */
  public copyOf(): FillsCopy {
    const now = this.deps().now();
    return {
      savedAt: now,
      sinceMs: this.ring.largeSpanFromMs(),
      trades: this.ring.exportTrades(ORDER_FLOW_LARGE_FLOOR_USD, ORDER_FLOW_COPY_ROW_CAP),
    };
  }

  /** One look a minute: writes the copy when it is due and a large trade changed, and runs a gap-fill that was held back. */
  private tick(): void {
    const deps = this.deps();
    const now = deps.now();
    if (this.gapFillQueued && this.ring.isConnected()) void this.gapFill();
    if (now - this.lastCopyAt < ORDER_FLOW_COPY_EVERY_MS || this.copying) return;
    if (!this.ring.takeDirtyLarge()) return;
    this.lastCopyAt = now;
    this.copying = true;
    const copy = this.copyOf();
    void deps.store
      .set(ORDER_FLOW_FILLS_KEY, JSON.stringify(copy), ORDER_FLOW_COPY_REDIS_TTL_S)
      .then(() => this.failures.delete('copy'))
      .catch((error) => {
        // The next tick writes again: the rows stay marked as changed.
        this.report('copy', error);
        this.lastCopyAt = 0;
        this.ring.markLargeDirty();
      })
      .finally(() => {
        this.copying = false;
      });
  }
}
