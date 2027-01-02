import {
  OI_HISTORY_CONCURRENCY,
  OI_HISTORY_KEEP_S,
  OI_HISTORY_TIMEOUT_MS,
  OI_HISTORY_TTL_S,
  oiHistoryMarketKey,
  oiHistoryScopeKey,
} from '../../constants/perps.oi';
import { oiSeriesCopySchema, type OiHistoryHours, type OiScope, type OiSeriesCopy } from '../../contracts/perps/oi';
import type { HistoryFill } from '../../contracts/perps/history-fill';
import { PERPS_REASON } from '../../contracts/perps/status';
import { redisService } from '../../core/redis.service';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { buildOiHistory, buildSeries, marketPoints, scopePoints } from './perps.oi-history';
import { HistoryFillReader, historyFillKey } from './perps.history-fill.reader';
import { KeptCopies } from './perps.kept-copies';
import { lastClosedHour, windowStart } from './perps.market-hourly';
import type { SerializedAnswer } from './perps.markets';
import type { KnownMarkets } from './perps.registry';
import { snapshotKnownMarkets } from './perps.registry.snapshot';
import { PerpsOiService } from './perps.oi.service';

const SCOPES: readonly OiScope[] = ['all', 'native', 'hip3'];

/** What the answer of a series depends on. Every one has a default; the tests give fakes. */
export interface OiHistoryDeps {
  repository: Pick<PerpMarketHourlyRepository, 'readGroupHours' | 'readMarketHours'>;
  /** The markets a request may name (the tradable markets of the snapshot); null when there is no list yet. */
  known: () => Promise<KnownMarkets | null>;
  cache: Pick<typeof redisService, 'get' | 'set'>;
  /** How far the start-up fill of the hourly open interest is (a copy the fill keeps, never an upstream call). */
  historyFill: () => Promise<HistoryFill>;
  now: () => number;
}

const defaultDeps = (): OiHistoryDeps => ({
  repository: new PerpMarketHourlyRepository(),
  known: snapshotKnownMarkets,
  cache: redisService,
  historyFill: () => HistoryFillReader.getInstance().get('oi'),
  now: Date.now,
});

/** What a request for a series comes to. */
export type OiHistoryResult =
  | { kind: 'ok'; answer: SerializedAnswer }
  /** The market is not in the market list: 404. */
  | { kind: 'unknown' }
  /** There is no market list to check against yet: 503, try again shortly. */
  | { kind: 'warming' }
  /** The page is switched off, or the series could not be read now (every slot taken, or the query failed) and none is kept: 503. */
  | { kind: 'unavailable' };

/** What a request names: a perimeter, or one market in whatever case it was typed. */
export type OiHistorySubject = { scope: OiScope } | { market: string };

/**
 * `GET /perps/oi/history`: the hourly open interest of a perimeter (all, native, HIP-3) or of one market over
 * 24 h, 7 d, 30 d, 90 d or a year, read from our own hourly table and kept shared in Redis. The key space is
 * bounded: three perimeters plus the markets of the snapshot, times five windows; a market outside the list is
 * refused before any key or query exists.
 *
 * A series is read again once its TTL is over, by one read at a time per market (concurrent requests share it),
 * at most two reads at once in this process, each ending after a time limit. One read of the table gives the
 * three perimeters of a window together, so it fills all three keys. When no slot is free or the read fails, the
 * last copy is served (its status says how old it is); with none, the request is refused rather than queued.
 */
export class PerpsOiHistoryService {
  private static instance: PerpsOiHistoryService;

  private readonly copies: KeptCopies<OiSeriesCopy>;

  constructor(private readonly deps: OiHistoryDeps = defaultDeps()) {
    this.copies = new KeptCopies(deps, {
      concurrency: OI_HISTORY_CONCURRENCY,
      keepS: OI_HISTORY_KEEP_S,
      parse: (raw) => {
        const parsed = oiSeriesCopySchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      failure: 'Perps open interest: a history could not be read',
    });
  }

  public static getInstance(): PerpsOiHistoryService {
    if (!PerpsOiHistoryService.instance) PerpsOiHistoryService.instance = new PerpsOiHistoryService();
    return PerpsOiHistoryService.instance;
  }

  public async get(input: OiHistorySubject, hours: OiHistoryHours): Promise<OiHistoryResult> {
    if (!PerpsOiService.enabled()) return { kind: 'unavailable' };
    let subject: OiHistorySubject = input;
    if ('market' in input) {
      const known = await this.deps.known();
      if (!known) return { kind: 'warming' };
      const resolved = known.resolve(input.market);
      if (!resolved) return { kind: 'unknown' };
      subject = { market: resolved.market };
    }

    const key = 'market' in subject ? oiHistoryMarketKey(subject.market, hours) : oiHistoryScopeKey(subject.scope, hours);
    // The three perimeters of a window come from one read, so they share a flight; a market has its own.
    const flightKey = 'market' in subject ? key : `scopes:${hours}`;
    const describe = { subject: 'market' in subject ? subject.market : subject.scope, hours };
    const copy = await this.copies.serve(key, OI_HISTORY_TTL_S[hours], flightKey, describe, () => this.read(subject, hours));
    return copy ? { kind: 'ok', answer: this.serialize(copy, subject, hours, await this.deps.historyFill()) } : { kind: 'unavailable' };
  }

  /** One read of the table: the copies it makes, by key (one for a market, three for the perimeters). */
  private async read(subject: OiHistorySubject, hours: OiHistoryHours): Promise<Map<string, OiSeriesCopy>> {
    const computedAt = this.deps.now();
    const toHourMs = lastClosedHour(computedAt);
    const fromHour = windowStart(toHourMs, hours);
    const limits = { timeoutMs: OI_HISTORY_TIMEOUT_MS };
    const copies = new Map<string, OiSeriesCopy>();
    if ('market' in subject) {
      const rows = await this.deps.repository.readMarketHours(subject.market, fromHour, toHourMs, limits);
      copies.set(oiHistoryMarketKey(subject.market, hours), { computedAt, toHourMs, series: buildSeries(marketPoints(rows), toHourMs, hours, false) });
    } else {
      const rows = await this.deps.repository.readGroupHours(fromHour, toHourMs, limits);
      for (const scope of SCOPES) {
        copies.set(oiHistoryScopeKey(scope, hours), { computedAt, toHourMs, series: buildSeries(scopePoints(rows, scope), toHourMs, hours, true) });
      }
    }
    return copies;
  }

  private serialize(copy: OiSeriesCopy, subject: OiHistorySubject, hours: OiHistoryHours, fill: HistoryFill): SerializedAnswer {
    const answer = buildOiHistory(copy, subject, hours, this.deps.now(), fill);
    const stale = answer.series.reasons.includes(PERPS_REASON.OI_HISTORY_STALE);
    const name = 'market' in subject ? `market-${subject.market}` : `scope-${subject.scope}`;
    return {
      etag: `W/"perps-oi-history-${name}-${hours}-${copy.computedAt}${stale ? '-stale' : ''}${historyFillKey(fill)}"`,
      json: `{"success":true,"data":${JSON.stringify(answer)}}`,
    };
  }
}
