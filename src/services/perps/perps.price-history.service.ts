import {
  PRICE_HISTORY_CONCURRENCY,
  PRICE_HISTORY_KEEP_S,
  PRICE_HISTORY_TIMEOUT_MS,
  PRICE_HISTORY_TTL_S,
  priceHistoryKey,
} from '../../constants/perps.market';
import { markPriceCopySchema, type MarkPriceCopy, type PriceHistoryHours } from '../../contracts/perps/market';
import { PERPS_REASON } from '../../contracts/perps/status';
import { redisService } from '../../core/redis.service';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { KeptCopies } from './perps.kept-copies';
import { lastClosedHour, windowStart } from './perps.market-hourly';
import { marketPageEnabled } from './perps.market.switches';
import type { SerializedAnswer } from './perps.markets';
import { buildPriceHistory, buildPriceSeries } from './perps.price-history';
import type { KnownMarkets } from './perps.registry';
import { snapshotKnownMarkets } from './perps.registry.snapshot';

/** What the answer of a price line depends on. Every one has a default; the tests give fakes. */
export interface PriceHistoryDeps {
  repository: Pick<PerpMarketHourlyRepository, 'readMarketHours'>;
  /** The markets a request may name (the tradable markets of the snapshot); null when there is no list yet. */
  known: () => Promise<KnownMarkets | null>;
  cache: Pick<typeof redisService, 'get' | 'set'>;
  now: () => number;
  /** Whether the page is switched on; a read of the environment, so a test can flip it. */
  enabled: () => boolean;
}

const defaultDeps = (): PriceHistoryDeps => ({
  repository: new PerpMarketHourlyRepository(),
  known: snapshotKnownMarkets,
  cache: redisService,
  now: Date.now,
  enabled: marketPageEnabled,
});

/** What a request for a price line comes to. */
export type PriceHistoryResult =
  | { kind: 'ok'; answer: SerializedAnswer }
  /** The market is not in the market list: 404. */
  | { kind: 'unknown' }
  /** There is no market list to check against yet: 503, try again shortly. */
  | { kind: 'warming' }
  /** The page is switched off, or the line could not be read now (every slot taken, or the query failed) and none is kept: 503. */
  | { kind: 'unavailable' };

/**
 * `GET /perps/price/history`: the hourly mark price of one market over 24 h, 7 d or 30 d, read from our own
 * hourly table and kept shared in Redis. Bounded like the other hourly histories: the key space is the markets of
 * the snapshot times three windows (a market outside the list is refused before any key or query exists), a line is
 * read again once its TTL is over by one read at a time per market, at most two at once in this process, each
 * ending after a time limit; with no slot or a failed read the last copy is served with its age, with none the
 * request is refused rather than queued.
 */
export class PerpsPriceHistoryService {
  private static instance: PerpsPriceHistoryService;

  private readonly copies: KeptCopies<MarkPriceCopy>;

  constructor(private readonly deps: PriceHistoryDeps = defaultDeps()) {
    this.copies = new KeptCopies(deps, {
      concurrency: PRICE_HISTORY_CONCURRENCY,
      keepS: PRICE_HISTORY_KEEP_S,
      parse: (raw) => {
        const parsed = markPriceCopySchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      failure: 'Perps market page: a price line could not be read',
    });
  }

  public static getInstance(): PerpsPriceHistoryService {
    if (!PerpsPriceHistoryService.instance) PerpsPriceHistoryService.instance = new PerpsPriceHistoryService();
    return PerpsPriceHistoryService.instance;
  }

  public async get(market: string, hours: PriceHistoryHours): Promise<PriceHistoryResult> {
    if (!this.deps.enabled()) return { kind: 'unavailable' };
    const known = await this.deps.known();
    if (!known) return { kind: 'warming' };
    const resolved = known.resolve(market);
    if (!resolved) return { kind: 'unknown' };

    const key = priceHistoryKey(resolved.market, hours);
    const copy = await this.copies.serve(key, PRICE_HISTORY_TTL_S[hours], key, { market: resolved.market, hours }, () => this.read(resolved.market, hours));
    return copy ? { kind: 'ok', answer: this.serialize(copy, resolved.market, hours) } : { kind: 'unavailable' };
  }

  /** One read of the table: the copy it makes, by key. */
  private async read(market: string, hours: PriceHistoryHours): Promise<Map<string, MarkPriceCopy>> {
    const computedAt = this.deps.now();
    const toHourMs = lastClosedHour(computedAt);
    const rows = await this.deps.repository.readMarketHours(market, windowStart(toHourMs, hours), toHourMs, { timeoutMs: PRICE_HISTORY_TIMEOUT_MS });
    return new Map([[priceHistoryKey(market, hours), { computedAt, toHourMs, series: buildPriceSeries(rows, toHourMs, hours) }]]);
  }

  private serialize(copy: MarkPriceCopy, market: string, hours: PriceHistoryHours): SerializedAnswer {
    const answer = buildPriceHistory(copy, market, hours, this.deps.now());
    const stale = answer.series.reasons.includes(PERPS_REASON.PRICE_HISTORY_STALE);
    return {
      etag: `W/"perps-price-history-${market}-${hours}-${copy.computedAt}${stale ? '-stale' : ''}"`,
      json: `{"success":true,"data":${JSON.stringify(answer)}}`,
    };
  }
}
