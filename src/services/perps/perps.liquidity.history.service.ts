import {
  LIQUIDITY_HISTORY_CONCURRENCY,
  LIQUIDITY_HISTORY_KEEP_S,
  LIQUIDITY_HISTORY_TIMEOUT_MS,
  LIQUIDITY_HISTORY_TTL_S,
  liquidityHistoryKey,
} from '../../constants/perps.liquidity';
import { liquiditySeriesCopySchema, type LiquidityHistoryHours, type LiquiditySeriesCopy } from '../../contracts/perps/liquidity';
import { PERPS_REASON } from '../../contracts/perps/status';
import { redisService } from '../../core/redis.service';
import { PerpLiquidityHourlyRepository } from '../../repositories/prisma/perp-liquidity-hourly.repository';
import { buildLiquidityHistory, buildSeries } from './perps.liquidity';
import { KeptCopies } from './perps.kept-copies';
import { PerpsLiquidityService } from './perps.liquidity.service';
import { lastClosedHour, windowStart } from './perps.market-hourly';
import type { SerializedAnswer } from './perps.markets';
import type { KnownMarkets } from './perps.registry';
import { snapshotKnownMarkets } from './perps.registry.snapshot';

/** What the answer of a series depends on. Every one has a default; the tests give fakes. */
export interface LiquidityHistoryDeps {
  repository: Pick<PerpLiquidityHourlyRepository, 'readHours'>;
  /** The markets a request may name (the tradable markets of the snapshot); null when there is no list yet. */
  known: () => Promise<KnownMarkets | null>;
  cache: Pick<typeof redisService, 'get' | 'set'>;
  now: () => number;
}

const defaultDeps = (): LiquidityHistoryDeps => ({
  repository: new PerpLiquidityHourlyRepository(),
  known: snapshotKnownMarkets,
  cache: redisService,
  now: Date.now,
});

/** What a request for a series comes to. */
export type LiquidityHistoryResult =
  | { kind: 'ok'; answer: SerializedAnswer }
  /** The market is not in the market list: 404. */
  | { kind: 'unknown' }
  /** There is no market list to check against yet: 503, try again shortly. */
  | { kind: 'warming' }
  /** The page is switched off, or the series could not be read now (every slot taken, or the query failed) and none is kept: 503. */
  | { kind: 'unavailable' };

/**
 * `GET /perps/liquidity/history`: the hourly book depth, spread and order cost of one market over 24 h, 7 d or 30 d,
 * read from our own hourly table and kept shared in Redis. The key space is bounded (the markets of the snapshot
 * times three windows; a market outside the list is refused before any key or query exists). A series is read again
 * once its TTL is over, by one read at a time per market, at most two reads at once in this process, each ending
 * after a time limit; with no slot or a failed read the last copy is served with its age, and with none the request
 * is refused rather than queued.
 */
export class PerpsLiquidityHistoryService {
  private static instance: PerpsLiquidityHistoryService;

  private readonly copies: KeptCopies<LiquiditySeriesCopy>;

  constructor(private readonly deps: LiquidityHistoryDeps = defaultDeps()) {
    this.copies = new KeptCopies(deps, {
      concurrency: LIQUIDITY_HISTORY_CONCURRENCY,
      keepS: LIQUIDITY_HISTORY_KEEP_S,
      parse: (raw) => {
        const parsed = liquiditySeriesCopySchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      failure: 'Perps liquidity: a history could not be read',
    });
  }

  public static getInstance(): PerpsLiquidityHistoryService {
    if (!PerpsLiquidityHistoryService.instance) PerpsLiquidityHistoryService.instance = new PerpsLiquidityHistoryService();
    return PerpsLiquidityHistoryService.instance;
  }

  public async get(market: string, hours: LiquidityHistoryHours): Promise<LiquidityHistoryResult> {
    if (!PerpsLiquidityService.enabled()) return { kind: 'unavailable' };
    const known = await this.deps.known();
    if (!known) return { kind: 'warming' };
    const resolved = known.resolve(market);
    if (!resolved) return { kind: 'unknown' };

    const key = liquidityHistoryKey(resolved.market, hours);
    const copy = await this.copies.serve(key, LIQUIDITY_HISTORY_TTL_S[hours], key, { market: resolved.market, hours }, () => this.read(resolved.market, hours));
    return copy ? { kind: 'ok', answer: this.serialize(copy, resolved.market, hours) } : { kind: 'unavailable' };
  }

  /** One read of the table: the copy it makes, by key. */
  private async read(market: string, hours: LiquidityHistoryHours): Promise<Map<string, LiquiditySeriesCopy>> {
    const computedAt = this.deps.now();
    const toHourMs = lastClosedHour(computedAt);
    const rows = await this.deps.repository.readHours(market, windowStart(toHourMs, hours), toHourMs, { timeoutMs: LIQUIDITY_HISTORY_TIMEOUT_MS });
    return new Map([[liquidityHistoryKey(market, hours), { computedAt, toHourMs, series: buildSeries(rows, toHourMs, hours) }]]);
  }

  private serialize(copy: LiquiditySeriesCopy, market: string, hours: LiquidityHistoryHours): SerializedAnswer {
    const answer = buildLiquidityHistory(copy, market, hours, this.deps.now());
    const stale = answer.series.reasons.includes(PERPS_REASON.LIQUIDITY_HISTORY_STALE);
    return {
      etag: `W/"perps-liquidity-history-${market}-${hours}-${copy.computedAt}${stale ? '-stale' : ''}"`,
      json: `{"success":true,"data":${JSON.stringify(answer)}}`,
    };
  }
}
