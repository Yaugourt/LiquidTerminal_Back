import { z } from 'zod';
import {
  SPOT_FILLS_COVERAGE_KEY,
  SPOT_FILLS_LARGE_KEY,
  SPOT_FILLS_LARGE_TTL_S,
  SPOT_FILLS_LATEST_KEY,
  SPOT_FILLS_SAVE_EVERY_MS,
  SPOT_FILLS_TICK_MS,
  SPOT_FILLS_TTL_S,
  SPOT_LARGE_TRADE_FLOORS_USD,
  SPOT_LARGE_TRADES_KEEP_MS,
  SPOT_LARGE_TRADES_ROW_CAP,
  SPOT_LATEST_TRADES_KEPT,
} from '../../../constants/spot';
import { largeTradeSchema, type LargeTrade } from '../../../contracts/perps/order-flow';
import { spotFillsCoverageSchema, spotTradeSchema, type SpotTrade } from '../../../contracts/spot/fills';
import { HypeDexerLiveDataWSClient } from '../../../clients/hypedexer/websocket/live-data.ws.client';
import { redisService } from '../../../core/redis.service';
import type { NormalizedFill } from '../../../types/fill-alerts.types';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { isSpotCoin } from '../../../utils/twap-coin';
import { LargeFillsRing } from '../../perps/perps.fills-ring';
import { twapTimeMs } from '../../perps/perps.twap';
import { SpotFillsCoverage, SpotLatestTrades, spotTradeOf } from './spot.fills';
import type { SpotModel } from './spot.model';
import { SpotModelReader } from './spot.model.reader';
import { spotFillsEnabled } from './spot.switches';

const CONTEXT = 'SpotFillsFeed';
const LARGE_FLOOR = SPOT_LARGE_TRADE_FLOORS_USD[0];

/** The part of the HypeDexer live-data client the feed uses (the TWAP book and the other fill feeds use the same one). */
export type SpotFillsClient = Pick<HypeDexerLiveDataWSClient, 'start' | 'stop' | 'onFill' | 'onConnectionChange' | 'getConnection'>;

/** What the feed leans on. Every one has a default; the tests give fakes. */
export interface SpotFillsFeedDeps {
  client: SpotFillsClient;
  /** The listed pairs and the prices of their quote tokens, from the spot poller's copy. */
  model(): Promise<SpotModel | null>;
  /** Every method rejects when Redis cannot be reached: "not stored" and "could not be read" must never look alike. */
  store: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, ttlS: number): Promise<void>;
    hashGet(key: string): Promise<Record<string, string>>;
    hashSet(key: string, fields: Record<string, string>, ttlS: number): Promise<void>;
  };
  now(): number;
}

function redis(): ReturnType<typeof redisService.getClient> {
  if (!redisService.isHealthy()) throw new Error('Redis is not available');
  return redisService.getClient();
}

const defaultDeps = (): SpotFillsFeedDeps => ({
  client: HypeDexerLiveDataWSClient.getInstance(),
  model: () => SpotModelReader.getInstance().get(),
  store: {
    get: async (key) => redis().get(key),
    set: async (key, value, ttlS) => {
      await redis().set(key, value, 'EX', ttlS);
    },
    hashGet: async (key) => redis().hgetall(key),
    hashSet: async (key, fields, ttlS) => {
      await redis().hset(key, fields);
      await redis().expire(key, ttlS);
    },
  },
  now: Date.now,
});

function fillTime(time: string | number): number | null {
  const ms = typeof time === 'number' ? time : /^\d+$/.test(time) ? Number(time) : twapTimeMs(time);
  return ms !== null && Number.isFinite(ms) ? ms : null;
}

function json(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** A copy parsed by `schema`, null when there is none or it is not one this version writes. */
function copyOf<T>(key: string, raw: string | null | undefined, schema: z.ZodType<T>): T | null {
  if (raw === null || raw === undefined) return null;
  const parsed = schema.safeParse(json(raw));
  if (parsed.success) return parsed.data;
  logDeduplicator.warn(`${CONTEXT}: a copy in Redis is not what this version writes, ignored`, { key });
  return null;
}

/** What the pages read of the coverage. */
export interface SpotFillsSeen {
  /** Every trade from here has been seen, the holes apart; null before the first one could be. */
  since: number | null;
  /** Since when nothing is seen (socket down, or pairs unknown); null while listening. */
  deafSince: number | null;
  holes: Array<{ fromMs: number; toMs: number | null }>;
}

/**
 * Keeps the latest trades of every listed spot pair and the large trades of the last 24 hours, from the live fills
 * socket the back already holds (the client is reference-counted: no socket, no subscription of its own). It makes no
 * upstream call at all: what the socket missed stays missing, and the coverage says where.
 *
 * The frame costs one comparison per fill that is not spot, and one map lookup per spot fill. Everything else (which
 * pairs are listed and what their quote is worth, the copies in Redis) runs off the frame, on a timer. A failure here
 * is logged once and never reaches the other consumers of the socket.
 *
 * Restart: the copies are read back and merged with what already came in (a trade is one line, one row), and the time
 * between their last write and the first moment listening again is a hole. Nothing is written over a copy before the
 * copies have been read.
 */
export class SpotFillsFeedService {
  private static instance: SpotFillsFeedService;

  private readonly overrides: Partial<SpotFillsFeedDeps>;
  private resolved: SpotFillsFeedDeps | null = null;

  private latest = new SpotLatestTrades();
  private coverage = new SpotFillsCoverage();
  private ring: LargeFillsRing | null = null;
  /** The listed pairs: the price of each one's quote token in dollars, null when it has none. */
  private pairs: ReadonlyMap<string, number | null> = new Map();
  private started = false;
  private connected = false;
  private unsubscribes: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;
  private restored = false;
  private restoring = false;
  private saving = false;
  private lastSaveAt = 0;
  private readonly failures = new Set<string>();
  /** Bumped at every start and stop: work of an older epoch is dropped. */
  private epoch = 0;

  constructor(overrides: Partial<SpotFillsFeedDeps> = {}) {
    this.overrides = overrides;
  }

  public static getInstance(): SpotFillsFeedService {
    if (!SpotFillsFeedService.instance) SpotFillsFeedService.instance = new SpotFillsFeedService();
    return SpotFillsFeedService.instance;
  }

  private deps(): SpotFillsFeedDeps {
    if (!this.resolved) this.resolved = { ...defaultDeps(), ...this.overrides };
    return this.resolved;
  }

  /** The ring's arrays are allocated only by a feed that starts. */
  private large(): LargeFillsRing {
    this.ring ??= new LargeFillsRing({
      rowCap: SPOT_LARGE_TRADES_ROW_CAP,
      keepMs: SPOT_LARGE_TRADES_KEEP_MS,
      floorUsd: LARGE_FLOOR,
      largeFloorUsd: LARGE_FLOOR,
      accepts: isSpotCoin,
      now: () => this.deps().now(),
    });
    return this.ring;
  }

  /* ---- What the pages read ---- */

  public isOn(): boolean {
    return this.started;
  }

  /** The latest trades of a pair, the newest first. */
  public latestTrades(coin: string): readonly SpotTrade[] {
    return this.latest.of(coin);
  }

  /**
   * The large trades since `sinceMs` (24 hours at most), the newest first. `notionalUsd` is in dollars at the quote
   * token's price when the trade came in; `px` is in the quote token.
   */
  public largeTrades(sinceMs: number): LargeTrade[] {
    return this.large().exportTrades(LARGE_FLOOR, SPOT_LARGE_TRADES_ROW_CAP).filter((trade) => trade.time >= sinceMs);
  }

  /**
   * The large trades at or before this time may be missing because of the row cap, not the clock; 0 while none are. A
   * full ring counts as cut below its oldest row: what was read back after a restart may have been cut before.
   */
  public largeCutMs(): number {
    const ring = this.large();
    const full = ring.size >= ring.rowCap ? ring.oldestMs() : null;
    return Math.max(ring.capHorizon(), full ?? 0);
  }

  /** Changes whenever `latestTrades`, `largeTrades` or `seen` does: what an answer made from them is kept against. */
  public stamp(): string {
    return [this.started, this.latest.version, this.ring?.version ?? 0, this.coverage.sinceMs(), this.coverage.deafSinceMs(), this.coverage.holes().length].join(' ');
  }

  public seen(): SpotFillsSeen {
    return { since: this.coverage.sinceMs(), deafSince: this.coverage.deafSinceMs(), holes: this.coverage.holes() };
  }

  /* ---- Lifecycle ---- */

  /** Follows the shared client and reads the copies back. Idempotent; off with `SPOT_FILLS_ENABLED=false`. */
  public start(): void {
    if (this.started || !spotFillsEnabled()) return;
    const deps = this.deps();
    this.started = true;
    this.epoch++;
    this.unsubscribes = [
      deps.client.onFill((fills) => {
        try {
          this.onFills(fills);
        } catch (error) {
          this.report('fills', error);
        }
      }),
      deps.client.onConnectionChange((connected, at) => {
        try {
          this.handleConnection(connected, at);
        } catch (error) {
          this.report('connection', error);
        }
      }),
    ];
    try {
      deps.client.start();
    } catch (error) {
      this.report('start', error);
    }
    // The socket may be open already (another consumer started it).
    this.connected = deps.client.getConnection().connected;

    void this.tick();
    this.timer = setInterval(() => void this.tick(), SPOT_FILLS_TICK_MS);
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
    logDeduplicator.info(`${CONTEXT}: Stopped`);
  }

  private report(what: string, error: unknown): void {
    if (this.failures.has(what)) return;
    this.failures.add(what);
    logDeduplicator.error(`${CONTEXT}: ${what} failed, the other consumers of the live fills are not affected`, { error: error instanceof Error ? error.message : String(error) });
  }

  private recovered(what: string): void {
    if (this.failures.delete(what)) logDeduplicator.info(`${CONTEXT}: ${what} works again`);
  }

  /* ---- The stream ---- */

  private onFills(fills: NormalizedFill[]): void {
    let large: NormalizedFill[] | null = null;
    for (const fill of fills) {
      if (fill.source !== 'spot') continue;
      const quoteUsd = this.pairs.get(fill.coin);
      if (quoteUsd === undefined || !Number.isFinite(fill.tid)) continue;
      const time = fillTime(fill.time);
      if (time === null || !(fill.px > 0) || !(fill.sz > 0)) continue;
      this.latest.add(fill.coin, spotTradeOf(fill, time));
      // A quote token without a price: the trade cannot be sized in dollars.
      const usd = quoteUsd === null ? 0 : fill.notionalUsd * quoteUsd;
      if (usd >= LARGE_FLOOR) (large ??= []).push({ ...fill, time, notionalUsd: usd });
    }
    if (large) this.large().offer(large);
  }

  private handleConnection(connected: boolean, at: number): void {
    // A consumer that failed on frames gets one new log line after each reconnection, not one per frame.
    this.failures.delete('fills');
    this.connected = connected;
    if (!connected) this.coverage.deaf(at);
    // Never from before now: what came before this process followed the socket was not seen.
    else this.listen();
  }

  private listen(): void {
    if (this.connected && this.pairs.size > 0) this.coverage.listening(this.deps().now());
  }

  /* ---- The timer ---- */

  /** Runs what is due. Public so that a test can run it without waiting; the timer calls it every few seconds. */
  public async tick(): Promise<void> {
    if (!this.started) return;
    if (!this.restored && !this.restoring) await this.restore();
    await this.readPairs();
    if (this.restored && !this.saving && this.deps().now() - this.lastSaveAt >= SPOT_FILLS_SAVE_EVERY_MS) await this.save();
  }

  /** The listed pairs and their quotes' prices. A read that gives nothing leaves those held. */
  private async readPairs(): Promise<void> {
    const epoch = this.epoch;
    try {
      const model = await this.deps().model();
      if (!model || model.pairs.length === 0 || epoch !== this.epoch) return;
      this.pairs = new Map(model.pairs.map((pair) => [pair.coin, model.quotePrices.get(pair.quote.index) ?? null]));
      this.latest.retain(this.pairs);
      this.listen();
      this.recovered('pairs');
    } catch (error) {
      this.report('pairs', error);
    }
  }

  /* ---- The Redis copies ---- */

  /** Every copy or none: until all are read nothing is written over them. Tried again at the next tick. */
  private async restore(): Promise<void> {
    this.restoring = true;
    const epoch = this.epoch;
    try {
      const { store } = this.deps();
      const [coverage, latest, large] = await Promise.all([store.get(SPOT_FILLS_COVERAGE_KEY), store.hashGet(SPOT_FILLS_LATEST_KEY), store.get(SPOT_FILLS_LARGE_KEY)]);
      if (epoch !== this.epoch) return;
      for (const [coin, raw] of Object.entries(latest)) {
        const trades = copyOf(`${SPOT_FILLS_LATEST_KEY} ${coin}`, raw, z.array(spotTradeSchema).max(SPOT_LATEST_TRADES_KEPT));
        for (const trade of trades ?? []) this.latest.add(coin, trade);
      }
      this.large().merge(copyOf(SPOT_FILLS_LARGE_KEY, large, z.array(largeTradeSchema)) ?? []);
      const held = copyOf(SPOT_FILLS_COVERAGE_KEY, coverage, spotFillsCoverageSchema);
      if (held) this.coverage.restore(held);
      this.restored = true;
      this.recovered('restore');
    } catch (error) {
      this.report('restore', error);
    } finally {
      this.restoring = false;
    }
  }

  /**
   * Writes what changed, then how far the copies reach. That last one is written only when the trades were: a copy that
   * says less than it could is a hole at the next restart, one that says more would hide one.
   */
  private async save(): Promise<void> {
    this.saving = true;
    const { store, now } = this.deps();
    const at = now();
    this.lastSaveAt = at;
    // Taken before any write: the coverage says no more than the trades written beside it.
    const coverage = this.coverage.copy(at);
    const latest = this.latest.takeChanged();
    const large = this.large().takeDirtyLarge() ? this.large().exportTrades(LARGE_FLOOR, SPOT_LARGE_TRADES_ROW_CAP) : null;
    let written = true;
    try {
      if (latest.length > 0) {
        const fields = Object.fromEntries(latest.map(([coin, trades]) => [coin, JSON.stringify(trades)]));
        await store.hashSet(SPOT_FILLS_LATEST_KEY, fields, SPOT_FILLS_TTL_S).catch((error: unknown) => {
          written = false;
          this.latest.markChanged(latest.map(([coin]) => coin));
          this.report('save', error);
        });
      }
      if (large) {
        await store.set(SPOT_FILLS_LARGE_KEY, JSON.stringify(large), SPOT_FILLS_LARGE_TTL_S).catch((error: unknown) => {
          written = false;
          this.large().markLargeDirty();
          this.report('save', error);
        });
      }
      if (written && coverage) {
        await store.set(SPOT_FILLS_COVERAGE_KEY, JSON.stringify(coverage), SPOT_FILLS_TTL_S);
        this.recovered('save');
      }
    } catch (error) {
      this.report('save', error);
    } finally {
      this.saving = false;
    }
  }
}
