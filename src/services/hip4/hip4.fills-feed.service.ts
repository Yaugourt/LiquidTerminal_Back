import {
  HIP4_ATTRIBUTION_EVERY_MS,
  HIP4_FEES_DAY_KEY_PREFIX,
  HIP4_FEES_DAY_TTL_S,
  HIP4_FILLS_GAP_FILL_LIMIT,
  HIP4_FILLS_GAP_FILL_MIN_INTERVAL_MS,
  HIP4_FILLS_GAP_FILL_TRIES,
  HIP4_FILLS_RING_KEY,
  HIP4_FILLS_RING_TTL_S,
  HIP4_FILLS_SAVE_EVERY_MS,
  HIP4_FILLS_TICK_MS,
  HIP4_LAST_TRADES_KEY,
  HIP4_LAST_TRADES_TTL_S,
  HIP4_SEED_MAX_CALLS,
  HIP4_SEED_MIN_CONTRACTS,
  HIP4_SEED_RETRY_MS,
  HIP4_SIZES_KEY,
  HIP4_SIZES_TTL_S,
} from '../../constants/hip4';
import {
  hip4FeeDayCopySchema,
  hip4FillsRingCopySchema,
  hip4LastTradesCopySchema,
  hip4SizesCopySchema,
  type Hip4FeeDayCopy,
  type Hip4FillLine,
} from '../../contracts/hip4/fills';
import { HypeDexerHip4Client } from '../../clients/hypedexer/rest/hip4/hip4.client';
import { HypeDexerLiveDataWSClient } from '../../clients/hypedexer/websocket/live-data.ws.client';
import { redisService } from '../../core/redis.service';
import type { NormalizedFill } from '../../types/fill-alerts.types';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { Hip4FeeCounters, hip4CountedDays, hip4DayName } from './hip4.fee-counters';
import { hip4LineFromRest, hip4LineFromStream } from './hip4.fill-lines';
import { Hip4FillsState, type Hip4Attribution } from './hip4.fills-state';
import { Hip4SizeCounters } from './hip4.size-counters';
import type { Hip4Digest } from './hip4.digest';
import { Hip4DigestService, type Hip4DigestRead } from './hip4.digest.service';
import type { Hip4LastTrade, Hip4LastTrades } from './hip4.price';
import { hip4FillsFeedEnabled, hip4LastTradeSeedEnabled } from './hip4.switches';

const CONTEXT = 'Hip4FillsFeed';
const HASH = '#'.charCodeAt(0);

/** The part of the HypeDexer live-data client the feed uses (the TWAP book and the large fills use the same one). */
export type Hip4FillsClient = Pick<HypeDexerLiveDataWSClient, 'start' | 'stop' | 'onFill' | 'onConnectionChange' | 'getConnection'>;

/** What the feed leans on. Every one has a default; the tests give fakes. */
export interface Hip4FillsFeedDeps {
  client: Hip4FillsClient;
  /** The market list and contexts, from their Redis copies: which market an outcome is and which coins are busy. */
  digest(): Promise<Hip4DigestRead>;
  /** `/hip4/fills` of the provider, newest first. */
  fetchFills(params: { coin?: string; limit: number }): Promise<unknown>;
  /** Both reject when Redis cannot be reached: "not stored" and "could not be read" must never look alike. */
  store: { get(key: string): Promise<string | null>; set(key: string, value: string, ttlS: number): Promise<void> };
  now(): number;
}

function requireRedis(): void {
  if (!redisService.isHealthy()) throw new Error('Redis is not available');
}

const defaultDeps = (): Hip4FillsFeedDeps => ({
  client: HypeDexerLiveDataWSClient.getInstance(),
  digest: () => Hip4DigestService.getInstance().get(),
  fetchFills: (params) => HypeDexerHip4Client.getInstance().getFills(params),
  store: {
    get: async (key) => {
      requireRedis();
      return redisService.getClient().get(key);
    },
    set: async (key, value, ttlS) => {
      requireRedis();
      await redisService.getClient().set(key, value, 'EX', ttlS);
    },
  },
  now: Date.now,
});

/** The rows of a page of the provider's list, whether the client hands a bare array or an envelope with `data`. */
function linesOfPage(answer: unknown): Hip4FillLine[] {
  const data = Array.isArray(answer) ? answer : typeof answer === 'object' && answer !== null ? (answer as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) throw new Error('the list of fills is not an array');
  return data.map(hip4LineFromRest).filter((line): line is Hip4FillLine => line !== null);
}

/** Which market and deployer each outcome of a digest is. */
function attributions(digest: Hip4Digest): Map<number, Hip4Attribution> {
  const titles = new Map(digest.markets.map((market) => [`${market.kind}:${market.id}`, market.title]));
  const out = new Map<number, Hip4Attribution>();
  for (const [outcomeId, info] of digest.outcomeInfo) {
    const deployer = digest.deployerByOutcome.get(outcomeId);
    const title = titles.get(`${info.kind}:${info.marketId}`);
    if (deployer === undefined || title === undefined) continue;
    out.set(outcomeId, { deployer, market: { kind: info.kind, id: info.marketId, title, outcomeName: info.name } });
  }
  return out;
}

/**
 * Keeps the last trade of each HIP-4 coin, the lines of `GET /hip4/fills`, the floors of the fee counters and the trade
 * lines counted by size over 24 hours, from the live fills socket the back already holds (the client is reference-counted: no socket, no subscription of its own).
 *
 * The frame costs one comparison per fill that is not HIP-4. Everything else (which market is which, the copies in
 * Redis, the gap-fill, the seed) runs off the frame, on a timer or after a connection. A failure here is logged once
 * and never reaches the other consumers of the socket.
 *
 * Upstream calls, all to HypeDexer and none made by a request: one gap-fill of 200 lines after a (re)connection, at
 * most every ten minutes (tried again twice, a few seconds apart, when it fails), and at boot one line per busy outcome
 * that has no restored last trade (given up while the provider is down, then taken up again ten minutes later).
 */
export class Hip4FillsFeedService implements Hip4LastTrades {
  private static instance: Hip4FillsFeedService;

  private readonly overrides: Partial<Hip4FillsFeedDeps>;
  private resolved: Hip4FillsFeedDeps | null = null;

  private state = new Hip4FillsState();
  private counters = new Hip4FeeCounters();
  private sizes = new Hip4SizeCounters();
  private started = false;
  private unsubscribes: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;
  private downSince: number | null = null;
  private connectedAt: number | null = null;
  private restored = false;
  private restoring = false;
  private saving = false;
  private lastSaveAt = 0;
  private attributedAt = 0;
  private lastGapFillAt = -Infinity;
  /** Tries of the current gap-fill that are left after a failure; 0 when there is nothing to try again. */
  private gapFillTriesLeft = 0;
  private seeded = false;
  private seedDueAt = -Infinity;
  /** Outcomes the provider answered for: never asked again, and the bound of the seed's calls. */
  private readonly seedAnswered = new Set<number>();
  private readonly failures = new Set<string>();
  /** Bumped at every start and stop: work of an older epoch is dropped. */
  private epoch = 0;

  constructor(overrides: Partial<Hip4FillsFeedDeps> = {}) {
    this.overrides = overrides;
  }

  public static getInstance(): Hip4FillsFeedService {
    if (!Hip4FillsFeedService.instance) Hip4FillsFeedService.instance = new Hip4FillsFeedService();
    return Hip4FillsFeedService.instance;
  }

  private deps(): Hip4FillsFeedDeps {
    if (!this.resolved) this.resolved = { ...defaultDeps(), ...this.overrides };
    return this.resolved;
  }

  /* ---- What the routes read ---- */

  public isOn(): boolean {
    return this.started;
  }

  public lastTrade(coin: string): Hip4LastTrade | null {
    return this.state.lastTrade(coin);
  }

  /** The lines, the attribution and the holes, read only. */
  public get list(): Pick<Hip4FillsState, 'linesOf' | 'attributionOf' | 'outcomesOf' | 'since' | 'holes'> {
    return this.state;
  }

  /** Since when the socket has been down; null while it is connected. */
  public downSinceMs(): number | null {
    return this.downSince;
  }

  /** The counters of one UTC day (`2026-12-07`) as held, or null: floors, served by no route yet. */
  public feeDay(date: string): Hip4FeeDayCopy | null {
    return this.counters.dayOf(date);
  }

  /** The trade lines of the last 24 hours counted by size; null while nothing can be said. */
  public sizesAt(now: number): ReturnType<Hip4SizeCounters['read']> {
    return this.sizes.read(now);
  }

  /* ---- Lifecycle ---- */

  /** Follows the shared client and reads the copies back. Idempotent; off with `HIP4_FILLS_FEED_ENABLED=false`. */
  public start(): void {
    if (this.started || !hip4FillsFeedEnabled()) return;
    const deps = this.deps();
    this.started = true;
    this.epoch++;
    this.downSince = deps.now();
    this.unsubscribes = [
      deps.client.onFill((fills) => {
        try {
          this.onFills(fills);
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
    // The socket may be open already (another consumer started it): this one has seen nothing before this point.
    const connection = deps.client.getConnection();
    if (connection.connected) this.guard('connection', () => this.handleConnection(true, Math.max(connection.at ?? 0, deps.now())));

    this.tick();
    this.timer = setInterval(() => this.guard('tick', () => this.tick()), HIP4_FILLS_TICK_MS);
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

  private guard(what: string, work: () => void): void {
    try {
      work();
      this.recovered(what);
    } catch (error) {
      this.report(what, error);
    }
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
    let now = 0;
    for (const fill of fills) {
      if (fill.coin.charCodeAt(0) !== HASH) continue;
      const line = hip4LineFromStream(fill);
      if (!line) continue;
      now ||= this.deps().now();
      this.state.add(line);
      this.counters.count(line, this.state.attributionOf(line.outcomeId) !== null, now);
      this.sizes.count(line, now);
    }
  }

  private handleConnection(connected: boolean, at: number): void {
    // A consumer that failed on frames gets one new log line after each reconnection, not one per frame.
    this.failures.delete('fills');
    if (!connected) {
      this.downSince = at;
      this.state.openGap(at);
      this.sizes.disconnected(at);
      return;
    }
    this.downSince = null;
    this.connectedAt ??= at;
    this.state.since ??= at;
    this.sizes.connected(at);
    const closed = this.state.closeGap(at);
    if (closed) this.counters.addGap(closed);
    void this.gapFill();
  }

  /**
   * One page of the newest lines, for the list and the last trades only: a counter would count some of them twice. Not
   * queued when it comes within ten minutes of the last one: 200 lines read later would no longer reach the hole.
   */
  private async gapFill(): Promise<void> {
    const now = this.deps().now();
    if (now - this.lastGapFillAt < HIP4_FILLS_GAP_FILL_MIN_INTERVAL_MS) return;
    this.lastGapFillAt = now;
    await this.readGapFill(HIP4_FILLS_GAP_FILL_TRIES - 1);
  }

  private async readGapFill(triesLeft: number): Promise<void> {
    this.gapFillTriesLeft = 0;
    const epoch = this.epoch;
    try {
      const lines = linesOfPage(await this.deps().fetchFills({ limit: HIP4_FILLS_GAP_FILL_LIMIT }));
      if (epoch !== this.epoch) return;
      this.state.merge(lines);
      this.recovered('gap-fill');
    } catch (error) {
      if (epoch === this.epoch) this.gapFillTriesLeft = triesLeft;
      this.report('gap-fill', error);
    }
  }

  /* ---- The timer ---- */

  /** Runs what is due. Public so that a test can run it without waiting; the timer calls it every few seconds. */
  public tick(): void {
    if (!this.started) return;
    const now = this.deps().now();
    if (!this.restored && !this.restoring) void this.restore();
    if (this.gapFillTriesLeft > 0 && this.downSince === null) void this.readGapFill(this.gapFillTriesLeft - 1);
    if (now - this.attributedAt >= HIP4_ATTRIBUTION_EVERY_MS) void this.attribute();
    if (this.restored && !this.saving && now - this.lastSaveAt >= HIP4_FILLS_SAVE_EVERY_MS) void this.save();
  }

  /** Reads which market each outcome is, and seeds the last trades once. */
  private async attribute(): Promise<void> {
    const now = this.deps().now();
    this.attributedAt = now;
    const epoch = this.epoch;
    try {
      const { digest } = await this.deps().digest();
      // Without a market list there is nothing to attribute with: looked again at the next tick.
      if (!digest) this.attributedAt = 0;
      if (!digest || epoch !== this.epoch) return;
      this.state.setOutcomes(attributions(digest), now);
      this.recovered('attribution');
      if (this.restored) void this.seed(digest);
    } catch (error) {
      this.report('attribution', error);
    }
  }

  /**
   * One line of the provider's list for each busy outcome no trade is known of (after a restart without a copy, or a
   * market that has not traded since): once per process and outcome, and only once the copies have been read.
   */
  private async seed(digest: Hip4Digest): Promise<void> {
    // Without contexts no outcome is known to be busy: the seed waits for them.
    if (this.seeded || this.deps().now() < this.seedDueAt || !hip4LastTradeSeedEnabled() || digest.totals.contracts24h === null) return;
    this.seeded = true;
    const epoch = this.epoch;
    const wanted = [...digest.outcomeInfo]
      .filter(([id, info]) => (info.contracts24h ?? 0) >= HIP4_SEED_MIN_CONTRACTS && !this.seedAnswered.has(id) && !this.lastTrade(`#${id * 10}`) && !this.lastTrade(`#${id * 10 + 1}`))
      .sort((a, b) => (b[1].contracts24h as number) - (a[1].contracts24h as number))
      .slice(0, Math.max(0, HIP4_SEED_MAX_CALLS - this.seedAnswered.size));
    let failed = 0;
    // One at a time, and given up for ten minutes after three failures in a row: a provider that is down is not asked a
    // hundred times.
    for (const [id] of wanted) {
      try {
        const lines = linesOfPage(await this.deps().fetchFills({ coin: `#${id * 10}`, limit: 1 }));
        if (epoch !== this.epoch) return;
        this.seedAnswered.add(id);
        for (const line of lines) this.state.see(line);
        failed = 0;
        this.recovered('seed');
      } catch (error) {
        if (epoch !== this.epoch) return;
        this.report('seed', error);
        if (++failed < 3) continue;
        this.seedDueAt = this.deps().now() + HIP4_SEED_RETRY_MS;
        this.seeded = false;
        return;
      }
    }
  }

  /* ---- The Redis copies ---- */

  /** The copy under `key` parsed by `schema`, null when there is none or it is not one this version writes. */
  private async readCopy<T>(key: string, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }): Promise<T | null> {
    const raw = await this.deps().store.get(key);
    if (raw === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      value = null;
    }
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    logDeduplicator.warn(`${CONTEXT}: a copy in Redis is not what this version writes, ignored`, { key });
    return null;
  }

  /** Every copy or none: until all are read nothing is written over them and no line is counted. Tried again at the next tick. */
  private async restore(): Promise<void> {
    this.restoring = true;
    const epoch = this.epoch;
    try {
      const now = this.deps().now();
      const [trades, list, sizes, ...days] = await Promise.all([
        this.readCopy(HIP4_LAST_TRADES_KEY, hip4LastTradesCopySchema),
        this.readCopy(HIP4_FILLS_RING_KEY, hip4FillsRingCopySchema),
        this.readCopy(HIP4_SIZES_KEY, hip4SizesCopySchema),
        ...hip4CountedDays(now).map((day) => this.readCopy(`${HIP4_FEES_DAY_KEY_PREFIX}${hip4DayName(day)}`, hip4FeeDayCopySchema)),
      ]);
      if (epoch !== this.epoch) return;
      if (trades) this.state.restoreTrades(trades);
      const restartGap = list ? this.state.restoreList(list, this.connectedAt) : null;
      this.counters.restore(
        days.filter((day): day is Hip4FeeDayCopy => day !== null),
        this.deps().now()
      );
      if (restartGap) this.counters.addGap(restartGap);
      this.sizes.restore(sizes, this.deps().now());
      this.restored = true;
      // The seed waits for the copies: the next attribution is due now.
      this.attributedAt = 0;
      this.recovered('restore');
    } catch (error) {
      this.report('restore', error);
    } finally {
      this.restoring = false;
    }
  }

  /** Writes what changed. A copy that could not be written is marked as changed again. */
  private async save(): Promise<void> {
    this.saving = true;
    const now = this.deps().now();
    this.lastSaveAt = now;
    const writes: Array<{ key: string; value: object; ttlS: number; again: () => void }> = [];
    if (this.state.tradesChanged) {
      this.state.tradesChanged = false;
      writes.push({ key: HIP4_LAST_TRADES_KEY, value: this.state.tradesCopy(now), ttlS: HIP4_LAST_TRADES_TTL_S, again: () => (this.state.tradesChanged = true) });
    }
    if (this.state.listChanged) {
      this.state.listChanged = false;
      writes.push({ key: HIP4_FILLS_RING_KEY, value: this.state.listCopy(now), ttlS: HIP4_FILLS_RING_TTL_S, again: () => (this.state.listChanged = true) });
    }
    if (this.sizes.changed) {
      this.sizes.changed = false;
      writes.push({ key: HIP4_SIZES_KEY, value: this.sizes.copy(now), ttlS: HIP4_SIZES_TTL_S, again: () => (this.sizes.changed = true) });
    }
    for (const day of this.counters.takeChanged(now)) {
      writes.push({ key: `${HIP4_FEES_DAY_KEY_PREFIX}${day.date}`, value: day, ttlS: HIP4_FEES_DAY_TTL_S, again: () => this.counters.markChanged(day.date) });
    }
    try {
      for (const write of writes) {
        try {
          await this.deps().store.set(write.key, JSON.stringify(write.value), write.ttlS);
          this.recovered('save');
        } catch (error) {
          write.again();
          this.report('save', error);
        }
      }
    } finally {
      this.saving = false;
    }
  }
}
