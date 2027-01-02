import {
  FUNDING_SERIES_CONCURRENCY,
  FUNDING_SERIES_KEEP_S,
  FUNDING_SERIES_TIMEOUT_MS,
  FUNDING_SERIES_TTL_S,
  fundingSeriesKey,
} from '../../constants/perps.funding-history';
import { fundingSeriesCopySchema, type FundingHistoryDays, type FundingSeriesCopy } from '../../contracts/perps/funding-history';
import type { HistoryFill } from '../../contracts/perps/history-fill';
import { PERPS_REASON } from '../../contracts/perps/status';
import { redisService } from '../../core/redis.service';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { buildFundingHistory, buildFundingSeries, hoursOf } from './perps.funding-history';
import { PerpsFundingService } from './perps.funding.service';
import { HistoryFillReader, historyFillKey } from './perps.history-fill.reader';
import { KeptCopies } from './perps.kept-copies';
import { lastClosedHour, windowStart } from './perps.market-hourly';
import type { SerializedAnswer } from './perps.markets';
import type { KnownMarkets } from './perps.registry';
import { snapshotKnownMarkets } from './perps.registry.snapshot';

/** What the answer of a series depends on. Every one has a default; the tests give fakes. */
export interface FundingHistoryDeps {
  repository: Pick<PerpMarketHourlyRepository, 'readMarketHours'>;
  /** The markets a request may name (the tradable markets of the snapshot); null when there is no list yet. */
  known: () => Promise<KnownMarkets | null>;
  cache: Pick<typeof redisService, 'get' | 'set'>;
  /** How far the start-up fill of the paid rates is (a copy the fill keeps, never an upstream call). */
  historyFill: () => Promise<HistoryFill>;
  now: () => number;
}

const defaultDeps = (): FundingHistoryDeps => ({
  repository: new PerpMarketHourlyRepository(),
  known: snapshotKnownMarkets,
  cache: redisService,
  historyFill: () => HistoryFillReader.getInstance().get('funding'),
  now: Date.now,
});

/** What a request for a series comes to. */
export type FundingHistoryResult =
  | { kind: 'ok'; answer: SerializedAnswer }
  /** The market is not in the market list: 404. */
  | { kind: 'unknown' }
  /** There is no market list to check against yet: 503, try again shortly. */
  | { kind: 'warming' }
  /** The page is switched off, or the series could not be read now (every slot taken, or the query failed) and none is kept: 503. */
  | { kind: 'unavailable' };

/**
 * `GET /perps/funding/history`: one market's hourly funding rates over 7, 14, 30 or 90 days, read from our own
 * hourly table and kept shared in Redis. The key space is bounded: the markets of the snapshot times four
 * windows; a market outside the list is refused before any key or query exists.
 *
 * A series is read again once its TTL is over, by one read at a time per market and window (concurrent requests
 * share it), at most two reads at once in this process, each ending after a time limit. When no slot is free or the
 * read fails, the last copy is served (its status says how old it is); with none, the request is refused rather
 * than queued.
 */
export class PerpsFundingHistoryService {
  private static instance: PerpsFundingHistoryService;

  private readonly copies: KeptCopies<FundingSeriesCopy>;

  constructor(private readonly deps: FundingHistoryDeps = defaultDeps()) {
    this.copies = new KeptCopies(deps, {
      concurrency: FUNDING_SERIES_CONCURRENCY,
      keepS: FUNDING_SERIES_KEEP_S,
      parse: (raw) => {
        const parsed = fundingSeriesCopySchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      failure: 'Perps funding: a history could not be read',
    });
  }

  public static getInstance(): PerpsFundingHistoryService {
    if (!PerpsFundingHistoryService.instance) PerpsFundingHistoryService.instance = new PerpsFundingHistoryService();
    return PerpsFundingHistoryService.instance;
  }

  /** The series of the market a request names, in whatever case, over `days` days. */
  public async get(input: string, days: FundingHistoryDays): Promise<FundingHistoryResult> {
    if (!PerpsFundingService.enabled()) return { kind: 'unavailable' };
    const known = await this.deps.known();
    if (!known) return { kind: 'warming' };
    const resolved = known.resolve(input);
    if (!resolved) return { kind: 'unknown' };
    const { market } = resolved;

    const key = fundingSeriesKey(market, days);
    const copy = await this.copies.serve(key, FUNDING_SERIES_TTL_S[days], key, { market, days }, () => this.read(market, days));
    return copy ? { kind: 'ok', answer: this.serialize(copy, market, days, await this.deps.historyFill()) } : { kind: 'unavailable' };
  }

  /** One read of the table: the copy it makes, by key. */
  private async read(market: string, days: FundingHistoryDays): Promise<Map<string, FundingSeriesCopy>> {
    const computedAt = this.deps.now();
    const toHourMs = lastClosedHour(computedAt);
    const rows = await this.deps.repository.readMarketHours(market, windowStart(toHourMs, hoursOf(days)), toHourMs, { timeoutMs: FUNDING_SERIES_TIMEOUT_MS });
    return new Map([[fundingSeriesKey(market, days), { computedAt, toHourMs, series: buildFundingSeries(rows, toHourMs, days) }]]);
  }

  private serialize(copy: FundingSeriesCopy, market: string, days: FundingHistoryDays, fill: HistoryFill): SerializedAnswer {
    const answer = buildFundingHistory(copy, market, days, this.deps.now(), fill);
    const stale = answer.series.reasons.includes(PERPS_REASON.FUNDING_SERIES_STALE);
    return {
      etag: `W/"perps-funding-history-${market}-${days}-${copy.computedAt}${stale ? '-stale' : ''}${historyFillKey(fill)}"`,
      json: `{"success":true,"data":${JSON.stringify(answer)}}`,
    };
  }
}
