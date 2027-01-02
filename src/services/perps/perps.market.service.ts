import { createHash } from 'crypto';
import {
  MARKET_EVENTS_CONCURRENCY,
  MARKET_EVENTS_KEEP_S,
  MARKET_EVENTS_LIMIT,
  MARKET_EVENTS_SINCE_KEY,
  MARKET_EVENTS_SINCE_MEMO_MS,
  MARKET_EVENTS_TIMEOUT_MS,
  MARKET_EVENTS_TTL_S,
  MARKET_EVENTS_WAIT_MS,
  MARKET_MEMO_MAX_ENTRIES,
  MARKET_MEMO_MS,
  marketEventsKey,
} from '../../constants/perps.market';
import { marketEventsCopySchema, type MarketClosedCopy, type MarketEventsCopy, type MarketWindow, type PerpsMarket } from '../../contracts/perps/market';
import type { TwapView } from '../../contracts/perps/twap';
import { redisService } from '../../core/redis.service';
import { PerpMarketEventRepository } from '../../repositories/prisma/perp-market-event.repository';
import type { TwapLiveSnapshot } from '../../types/twap-live.types';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { SingleFlight } from '../../utils/singleFlight';
import { TwapLiveService } from '../twap/twap-live.service';
import { PerpsFillsFeedService } from './perps.fills-feed.service';
import { KeptCopies } from './perps.kept-copies';
import { buildMarketPage } from './perps.market';
import { RedisMarketClosedStore, type MarketClosedStore } from './perps.market-closed.service';
import { marketClosedEnabled, marketPageEnabled } from './perps.market.switches';
import type { SerializedAnswer } from './perps.markets';
import type { KnownMarkets } from './perps.registry';
import { snapshotKnownMarkets } from './perps.registry.snapshot';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';
import { PerpsTwapService } from './perps.twap.service';

/** What the answer depends on. Every one has a default; the tests give fakes. */
export interface MarketPageDeps {
  feed: Pick<PerpsFillsFeedService, 'ring' | 'isStarted' | 'feedState' | 'downTooLong'>;
  twapView: () => Promise<TwapView | null>;
  liveSnapshot: () => TwapLiveSnapshot | null;
  liveEnabled: () => boolean;
  snapshot: () => Promise<PerpsSnapshot | null>;
  closed: Pick<MarketClosedStore, 'read'>;
  closedEnabled: () => boolean;
  repository: Pick<PerpMarketEventRepository, 'readLast'>;
  cache: Pick<typeof redisService, 'get' | 'set'>;
  enabled: () => boolean;
  now: () => number;
}

const defaultDeps = (): MarketPageDeps => ({
  feed: PerpsFillsFeedService.getInstance(),
  twapView: () => PerpsTwapService.getInstance().read(),
  liveSnapshot: () => TwapLiveService.getInstance().getSnapshot(),
  liveEnabled: () => enabledUnlessFalseEnv('TWAP_LIVE_ENABLED'),
  snapshot: () => PerpsSnapshotService.getInstance().get(),
  closed: new RedisMarketClosedStore(),
  closedEnabled: marketClosedEnabled,
  repository: new PerpMarketEventRepository(),
  cache: redisService,
  enabled: marketPageEnabled,
  now: Date.now,
});

/** What a request for the market page comes to. */
export type MarketPageResult =
  | { kind: 'ok'; answer: SerializedAnswer }
  /** The market is not in the market list: 404. */
  | { kind: 'unknown' }
  /** There is no market list to check against yet: 503, try again shortly. */
  | { kind: 'warming' }
  /** The page is switched off, or no block of it has anything: 503. */
  | { kind: 'unavailable' };

/**
 * `GET /perps/market/:id`: what one market shows "now" on its page, in blocks of their own: its row and rank, its large
 * trades of the window, its TWAPs, its closed-trades summary and the journal of its changes. The history lines
 * (price, funding, open interest, liquidity, liquidations, positioning) are other routes with windows and failures of
 * their own, so a slow history never delays this answer.
 *
 * - A request makes no upstream call. It reads the snapshot, the ring, the TWAP view and the live book (all in this
 *   process or one Redis copy), one Redis key for the market's closed-trades summary, and the journal through a shared
 *   copy (at most one table read a minute per market, two at once in all, a time limit on each).
 * - The `:id` is checked against the market list before any key or fold exists, so memory and keys are bounded by the
 *   number of markets (365 today) times two windows. The answer of a market and window is built at most every 5 seconds
 *   and at most 200 are held.
 * - The journal is waited for 1.5 seconds at most: a slow table makes the block `unavailable` for that answer and the
 *   read finishes for the next one; it never holds the live figures back.
 */
export class PerpsMarketPageService {
  private static instance: PerpsMarketPageService;

  private readonly held = new Map<string, { at: number; answer: SerializedAnswer }>();
  private readonly flight = new SingleFlight();
  private readonly events: KeptCopies<MarketEventsCopy>;
  private since: { at: number; value: number | null } | null = null;

  constructor(
    private readonly deps: MarketPageDeps = defaultDeps(),
    private readonly known: () => Promise<KnownMarkets | null> = snapshotKnownMarkets
  ) {
    this.events = new KeptCopies(deps, {
      concurrency: MARKET_EVENTS_CONCURRENCY,
      keepS: MARKET_EVENTS_KEEP_S,
      parse: (raw) => {
        const parsed = marketEventsCopySchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      failure: 'Perps market page: a journal could not be read',
    });
  }

  public static getInstance(): PerpsMarketPageService {
    if (!PerpsMarketPageService.instance) PerpsMarketPageService.instance = new PerpsMarketPageService();
    return PerpsMarketPageService.instance;
  }

  public async get(market: string, window: MarketWindow): Promise<MarketPageResult> {
    if (!this.deps.enabled()) return { kind: 'unavailable' };
    const known = await this.known();
    if (!known) return { kind: 'warming' };
    const resolved = known.resolve(market);
    if (!resolved) return { kind: 'unknown' };

    const key = `${resolved.market}|${window}`;
    const held = this.held.get(key);
    const age = held ? this.deps.now() - held.at : -1;
    if (held && age >= 0 && age < MARKET_MEMO_MS) return { kind: 'ok', answer: held.answer };
    const answer = await this.flight.run(`market-page-${key}`, () => this.build(resolved.market, window, key));
    return answer ? { kind: 'ok', answer } : { kind: 'unavailable' };
  }

  /** The journal of a market, or null when it cannot be had within the wait: the read goes on and the next answer finds it. */
  private async readEvents(market: string): Promise<MarketEventsCopy | null> {
    const key = marketEventsKey(market);
    const read = this.events
      .serve(key, MARKET_EVENTS_TTL_S, key, { market }, async () => {
        const computedAt = this.deps.now();
        const rows = await this.deps.repository.readLast(market, MARKET_EVENTS_LIMIT, { timeoutMs: MARKET_EVENTS_TIMEOUT_MS });
        return new Map([[key, { computedAt, rows }]]);
      })
      .catch(() => null);
    let timer: NodeJS.Timeout | undefined;
    const wait = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), MARKET_EVENTS_WAIT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([read, wait]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** When the journal began (epoch ms), read from Redis at most once a minute; null when it has not begun or Redis cannot say. */
  private async readSince(): Promise<number | null> {
    const now = this.deps.now();
    if (this.since && now - this.since.at >= 0 && now - this.since.at < MARKET_EVENTS_SINCE_MEMO_MS) return this.since.value;
    const raw = await this.deps.cache.get(MARKET_EVENTS_SINCE_KEY).catch(() => null);
    const parsed = raw === null ? NaN : Number(raw);
    const value = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    this.since = { at: now, value };
    return value;
  }

  private async build(market: string, window: MarketWindow, key: string): Promise<SerializedAnswer | null> {
    const [view, snapshot, closed, events, since] = await Promise.all([
      this.deps.twapView().catch(() => null),
      this.deps.snapshot().catch(() => null),
      this.deps.closed.read(market).catch((): MarketClosedCopy | null => null),
      this.readEvents(market),
      this.readSince(),
    ]);
    const now = this.deps.now();
    const feed = this.deps.feed;
    const answer: PerpsMarket = buildMarketPage({
      id: market,
      window,
      now,
      snapshot,
      fills: { ring: feed.ring, started: feed.isStarted(), feed: feed.feedState(), downTooLong: feed.downTooLong(now) },
      twaps: { view, live: this.deps.liveEnabled() ? this.deps.liveSnapshot() : null, liveEnabled: this.deps.liveEnabled(), snapshot },
      closed,
      closedEnabled: this.deps.closedEnabled(),
      events,
      eventsSince: since,
    });
    if ([answer.row, answer.trades, answer.twaps, answer.closed, answer.events].every((block) => block.status === 'unavailable')) return null;
    // The ETag is a hash of what is sent. The answer moves with the clock (the window's edges, the orders' drain), so a
    // rebuilt answer is rarely the same one: a 304 is for the requests that come within the memo time of one another.
    const json = `{"success":true,"data":${JSON.stringify(answer)}}`;
    const serialized: SerializedAnswer = { etag: `W/"perps-market-${market}-${window}-${createHash('sha1').update(json).digest('hex').slice(0, 16)}"`, json };
    this.remember(key, now, serialized);
    return serialized;
  }

  /** Keeps an answer for the memo time, and drops the expired ones, then the oldest, past the cap. */
  private remember(key: string, at: number, answer: SerializedAnswer): void {
    this.held.set(key, { at, answer });
    if (this.held.size <= MARKET_MEMO_MAX_ENTRIES) return;
    for (const [other, entry] of this.held) if (at - entry.at >= MARKET_MEMO_MS) this.held.delete(other);
    while (this.held.size > MARKET_MEMO_MAX_ENTRIES) {
      const oldest = this.held.keys().next();
      if (oldest.done) break;
      this.held.delete(oldest.value);
    }
  }
}
