import {
  OI_HISTORY_CONCURRENCY,
  OI_HISTORY_KEEP_S,
  OI_HISTORY_TIMEOUT_MS,
  OI_HISTORY_TTL_S,
  oiHistoryMarketKey,
  oiHistoryScopeKey,
} from '../../constants/perps.oi';
import { oiSeriesCopySchema, type OiHistoryHours, type OiScope, type OiSeriesCopy } from '../../contracts/perps/oi';
import { PERPS_REASON } from '../../contracts/perps/status';
import { redisService } from '../../core/redis.service';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { FairGate } from '../../utils/fairGate';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { SingleFlight } from '../../utils/singleFlight';
import { buildOiHistory, buildSeries, lastClosedHour, marketPoints, scopePoints, windowStart } from './perps.oi-history';
import { PerpsOiService } from './perps.oi.service';
import type { SerializedAnswer } from './perps.markets';
import { knownMarkets, marketRegistry, type KnownMarkets } from './perps.registry';
import { PerpsSnapshotService } from './perps.snapshot.service';

const SCOPES: readonly OiScope[] = ['all', 'native', 'hip3'];

/** What the answer of a series depends on. Every one has a default; the tests give fakes. */
export interface OiHistoryDeps {
  repository: Pick<PerpMarketHourlyRepository, 'readGroupHours' | 'readMarketHours'>;
  /** The markets a request may name (the tradable markets of the snapshot); null when there is no list yet. */
  known: () => Promise<KnownMarkets | null>;
  cache: Pick<typeof redisService, 'get' | 'set'>;
  now: () => number;
}

const defaultDeps = (): OiHistoryDeps => ({
  repository: new PerpMarketHourlyRepository(),
  known: async () => {
    const snapshot = await PerpsSnapshotService.getInstance().get();
    return snapshot ? knownMarkets(marketRegistry(snapshot), []) : null;
  },
  cache: redisService,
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

  private readonly flight = new SingleFlight();
  private readonly gate = new FairGate({
    max: OI_HISTORY_CONCURRENCY,
    maxPerClient: OI_HISTORY_CONCURRENCY,
    maxWaiting: 0,
    maxWaitingPerClient: 0,
  });

  constructor(private readonly deps: OiHistoryDeps = defaultDeps()) {}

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
    const kept = await this.readCopy(key);
    if (kept && this.deps.now() - kept.computedAt < OI_HISTORY_TTL_S[hours] * 1000) return { kind: 'ok', answer: this.serialize(kept, subject, hours) };

    // The three perimeters of a window come from one read, so they share a flight; a market has its own.
    const flightKey = 'market' in subject ? key : `scopes:${hours}`;
    const fresh = await this.flight.run(flightKey, () => this.refresh(subject, hours));
    const copy = fresh?.get(key) ?? kept;
    return copy ? { kind: 'ok', answer: this.serialize(copy, subject, hours) } : { kind: 'unavailable' };
  }

  /**
   * One read of the table, if a slot is free: the copies it makes, by key (one for a market, three for the
   * perimeters). Null when no slot is free or the read fails (the caller falls back to the last copy).
   */
  private async refresh(subject: OiHistorySubject, hours: OiHistoryHours): Promise<Map<string, OiSeriesCopy> | null> {
    const release = this.gate.tryAcquire('oi-history');
    if (!release) return null;
    try {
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
      await Promise.all([...copies].map(([key, copy]) => this.deps.cache.set(key, JSON.stringify(copy), OI_HISTORY_KEEP_S)));
      return copies;
    } catch (error) {
      logDeduplicator.warn('Perps open interest: a history could not be read', {
        subject: 'market' in subject ? subject.market : subject.scope,
        hours,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    } finally {
      release();
    }
  }

  /** The copy in Redis, or null when there is none or it does not match its shape. */
  private async readCopy(key: string): Promise<OiSeriesCopy | null> {
    const raw = await this.deps.cache.get(key);
    if (!raw) return null;
    try {
      const parsed = oiSeriesCopySchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private serialize(copy: OiSeriesCopy, subject: OiHistorySubject, hours: OiHistoryHours): SerializedAnswer {
    const answer = buildOiHistory(copy, subject, hours, this.deps.now());
    const stale = answer.series.reasons.includes(PERPS_REASON.OI_HISTORY_STALE);
    const name = 'market' in subject ? `market-${subject.market}` : `scope-${subject.scope}`;
    return {
      etag: `W/"perps-oi-history-${name}-${hours}-${copy.computedAt}${stale ? '-stale' : ''}"`,
      json: `{"success":true,"data":${JSON.stringify(answer)}}`,
    };
  }
}
