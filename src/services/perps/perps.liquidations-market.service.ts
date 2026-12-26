import {
  LIQUIDATIONS_MARKET_CONCURRENCY,
  LIQUIDATIONS_MARKET_KEEP_S,
  LIQUIDATIONS_MARKET_TIMEOUT_MS,
  LIQUIDATIONS_MARKET_WINDOWS,
  MARKET_TOP_LIMIT,
  liquidationsMarketKey,
} from '../../constants/perps.liquidations';
import { marketLiquidationsViewSchema, type LiquidationsMarketWindow, type MarketLiquidationsView } from '../../contracts/perps/liquidations';
import { redisService } from '../../core/redis.service';
import { PerpsLiquidationsRepository } from '../../repositories/prisma/perps-liquidations.repository';
import { FairGate } from '../../utils/fairGate';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { SingleFlight } from '../../utils/singleFlight';
import { PerpsLiquidationsFeedReader } from './perps.liquidations-feed.reader';
import { buildMarketLiquidations } from './perps.liquidations-page';
import { PerpsLiquidationsPageService } from './perps.liquidations-page.service';
import type { SerializedAnswer } from './perps.markets';
import type { KnownMarkets } from './perps.registry';

const HOUR_MS = 3_600_000;

/** What the answer of a market depends on. Every one has a default; the tests give fakes. */
export interface LiquidationsMarketDeps {
  repository: Pick<PerpsLiquidationsRepository, 'readMarket'>;
  /** The markets a request may name; null when there is no list yet. */
  known: () => Promise<KnownMarkets | null>;
  cache: Pick<typeof redisService, 'get' | 'set'>;
  /** The latest event of the whole table, shared with the Overview. */
  feed: Pick<PerpsLiquidationsFeedReader, 'lastEventAt'>;
  now: () => number;
}

const defaultDeps = (): LiquidationsMarketDeps => ({
  repository: new PerpsLiquidationsRepository(),
  known: () => PerpsLiquidationsPageService.getInstance().known(),
  cache: redisService,
  feed: PerpsLiquidationsFeedReader.getInstance(),
  now: Date.now,
});

/** What a request for a market comes to. */
export type MarketLiquidationsResult =
  | { kind: 'ok'; answer: SerializedAnswer }
  /** The market is neither in the market list nor in the table of the last 30 days: 404. */
  | { kind: 'unknown' }
  /** There is no market list to check against yet: 503, try again shortly. */
  | { kind: 'warming' }
  /** The figures could not be read now (every slot taken, or the query failed) and none is kept: 503. */
  | { kind: 'unavailable' };

/**
 * `GET /perps/liquidations/market`: one market's liquidations over 24 h, 7 d or 30 d, read from our
 * own table and kept shared in Redis (the key space is bounded: the markets known times three
 * windows, and a name outside them is refused before any key exists).
 *
 * A figure is read again once its TTL (60 s for 24 h, 300 s for the others) is over, by one query at
 * a time per market (concurrent requests share it), at most two queries at once in this process, each
 * ending after 5 s. When no slot is free or the query fails, the last copy is served (its status
 * says how old it is); with none, the request is refused rather than queued.
 */
export class PerpsMarketLiquidationsService {
  private static instance: PerpsMarketLiquidationsService;

  private readonly flight = new SingleFlight();
  private readonly gate = new FairGate({
    max: LIQUIDATIONS_MARKET_CONCURRENCY,
    maxPerClient: LIQUIDATIONS_MARKET_CONCURRENCY,
    maxWaiting: 0,
    maxWaitingPerClient: 0,
  });

  constructor(private readonly deps: LiquidationsMarketDeps = defaultDeps()) {}

  public static getInstance(): PerpsMarketLiquidationsService {
    if (!PerpsMarketLiquidationsService.instance) PerpsMarketLiquidationsService.instance = new PerpsMarketLiquidationsService();
    return PerpsMarketLiquidationsService.instance;
  }

  public async get(input: string, window: LiquidationsMarketWindow): Promise<MarketLiquidationsResult> {
    const known = await this.deps.known();
    if (!known) return { kind: 'warming' };
    const resolved = known.resolve(input);
    if (!resolved) return { kind: 'unknown' };

    const key = liquidationsMarketKey(window, resolved.market);
    const kept = await this.readCopy(key);
    const ttlMs = LIQUIDATIONS_MARKET_WINDOWS[window].ttlS * 1000;
    if (kept && this.deps.now() - kept.computedAt < ttlMs) return { kind: 'ok', answer: this.serialize(kept) };

    const fresh = await this.flight.run(key, () => this.refresh(key, resolved, window));
    const view = fresh ?? kept;
    return view ? { kind: 'ok', answer: this.serialize(view) } : { kind: 'unavailable' };
  }

  /** One query for one market, if a slot is free; null when none is or the query fails (the caller falls back to the last copy). */
  private async refresh(key: string, resolved: { market: string; coins: string[] }, window: LiquidationsMarketWindow): Promise<MarketLiquidationsView | null> {
    const release = this.gate.tryAcquire('market');
    if (!release) return null;
    try {
      const { hours, stepMinutes } = LIQUIDATIONS_MARKET_WINDOWS[window];
      const computedAt = this.deps.now();
      const fromMs = computedAt - hours * HOUR_MS;
      const lastEventAt = await this.deps.feed.lastEventAt();
      const rows = await this.deps.repository.readMarket(
        resolved.coins,
        new Date(fromMs),
        new Date(computedAt),
        stepMinutes,
        MARKET_TOP_LIMIT,
        LIQUIDATIONS_MARKET_TIMEOUT_MS
      );
      const view: MarketLiquidationsView = {
        market: resolved.market,
        window,
        computedAt,
        fromMs,
        stepMinutes,
        lastEventAt,
        coin: rows.coin && { ...rows.coin, coin: resolved.market },
        buckets: rows.buckets,
        top: rows.top,
      };
      await this.deps.cache.set(key, JSON.stringify(view), LIQUIDATIONS_MARKET_KEEP_S);
      return view;
    } catch (error) {
      logDeduplicator.warn('Perps liquidations: a market could not be read', {
        market: resolved.market,
        window,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    } finally {
      release();
    }
  }

  /** The copy in Redis, or null when there is none or it does not match its shape. */
  private async readCopy(key: string): Promise<MarketLiquidationsView | null> {
    const raw = await this.deps.cache.get(key);
    if (!raw) return null;
    try {
      const parsed = marketLiquidationsViewSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private serialize(view: MarketLiquidationsView): SerializedAnswer {
    const now = this.deps.now();
    const stale = now - view.computedAt > 2 * LIQUIDATIONS_MARKET_WINDOWS[view.window].ttlS * 1000;
    return {
      etag: `W/"perps-liquidations-market-${view.window}-${view.market}-${view.computedAt}${stale ? '-stale' : ''}"`,
      json: `{"success":true,"data":${JSON.stringify(buildMarketLiquidations(view, now))}}`,
    };
  }
}
