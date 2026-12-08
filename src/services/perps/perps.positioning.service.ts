import {
  POSITIONING_COIN_TTL_S,
  POSITIONING_COPY_KEEP_S,
  POSITIONING_HISTORY_CONCURRENCY,
  POSITIONING_HISTORY_KEEP_S,
  POSITIONING_HISTORY_TIMEOUT_MS,
  POSITIONING_HISTORY_TTL_S,
  POSITIONING_LAST_KEY,
  POSITIONING_MEMBERS_KEY,
  positioningCoinKey,
  positioningHistoryKey,
} from '../../constants/perps.positioning';
import {
  aggregateCopySchema,
  membersCopySchema,
  positioningCoinCopySchema,
  positioningHistoryCopySchema,
  type AggregateCopy,
  type MembersCopy,
  type PositioningCoinCopy,
  type PositioningHistoryCopy,
  type PositioningHours,
} from '../../contracts/perps/positioning';
import { PERPS_REASON } from '../../contracts/perps/status';
import { redisService } from '../../core/redis.service';
import { PositioningRepository } from '../../repositories/prisma/positioning.repository';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { CopyReader } from './perps.copy-reader';
import { KeptCopies } from './perps.kept-copies';
import { windowStart } from './perps.market-hourly';
import type { SerializedAnswer } from './perps.markets';
import {
  aggregatePart,
  buildPositioning,
  buildPositioningCoin,
  buildPositioningCoinNotCovered,
  buildPositioningMarket,
  membersPart,
  positioningLastHour,
} from './perps.positioning';
import type { KnownMarkets } from './perps.registry';
import { snapshotKnownMarkets } from './perps.registry.snapshot';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** The loop's two copies are read again at most this often: the loop writes them once a minute. */
const COPY_MEMO_MS = 2_000;
/** A few answers are held (three windows); the key says what they were built from. */
interface Held {
  key: string;
  answer: SerializedAnswer;
}

/** The loop's copies, read for the page and for the leaderboards' "in the cohort" tag. One reader per key and process. */
export class PositioningCopies {
  private static instance: PositioningCopies;

  private readonly aggregate: CopyReader<AggregateCopy>;
  private readonly members: CopyReader<MembersCopy>;

  constructor(deps?: { cache: Pick<typeof redisService, 'get'>; now: () => number }) {
    this.aggregate = new CopyReader(POSITIONING_LAST_KEY, aggregateCopySchema, COPY_MEMO_MS, deps);
    this.members = new CopyReader(POSITIONING_MEMBERS_KEY, membersCopySchema, COPY_MEMO_MS, deps);
  }

  public static getInstance(): PositioningCopies {
    if (!PositioningCopies.instance) PositioningCopies.instance = new PositioningCopies();
    return PositioningCopies.instance;
  }

  public getAggregate(): Promise<AggregateCopy | null> {
    return this.aggregate.get();
  }

  public getMembers(): Promise<MembersCopy | null> {
    return this.members.get();
  }
}

/** What the answers of the page depend on. Every one has a default; the tests give fakes. */
export interface PositioningDeps {
  repository: Pick<PositioningRepository, 'readHistory' | 'readCoinHours'>;
  copies: Pick<PositioningCopies, 'getAggregate' | 'getMembers'>;
  /** The markets a request may name (the tradable markets of the snapshot); null when there is no list yet. */
  known: () => Promise<KnownMarkets | null>;
  /** The market snapshot (a copy in RAM or Redis, never an upstream call); null when there is none. */
  snapshot: () => Promise<PerpsSnapshot | null>;
  cache: Pick<typeof redisService, 'get' | 'set'>;
  now: () => number;
}

const defaultDeps = (): PositioningDeps => ({
  repository: new PositioningRepository(),
  copies: PositioningCopies.getInstance(),
  known: snapshotKnownMarkets,
  snapshot: () => PerpsSnapshotService.getInstance().get(),
  cache: redisService,
  now: Date.now,
});

/** What a request for one coin comes to (its history, or its holdings now). */
export type PositioningCoinResult =
  | { kind: 'ok'; answer: SerializedAnswer }
  /** The market is not in the market list: 404. */
  | { kind: 'unknown' }
  /** There is no market list to check against yet: 503, try again shortly. */
  | { kind: 'warming' }
  /** The page is switched off, or the series could not be read now (every slot taken, or the query failed) and none is kept: 503. */
  | { kind: 'unavailable' };

/**
 * `GET /perps/positioning` and `GET /perps/positioning/coin`.
 *
 * The page's book (totals, coins, cohort, members) is what the loop of `AggregatePositioningClient` kept in
 * Redis at its last tick (`positioning:aggregate:last` and `positioning:members`, a day): a request never builds
 * a snapshot and never asks an upstream, so a cold start or a provider outage shows `stale` or `unavailable`
 * blocks, never a wait. The history is read from our own table, once a minute per window, by one read at a time
 * per window and at most two at once in this process, each ending after a time limit; with no slot free or a failed
 * read the last copy is served. The key space is bounded: three windows, and one key per native market of the
 * list times three windows for a coin.
 */
export class PerpsPositioningService {
  private static instance: PerpsPositioningService;

  private readonly held = new Map<PositioningHours, Held>();
  /** The answers about one coin now, one per native coin of the market list. */
  private readonly heldMarkets = new Map<string, Held>();
  private readonly history: KeptCopies<PositioningHistoryCopy>;
  private readonly coins: KeptCopies<PositioningCoinCopy>;

  constructor(private readonly deps: PositioningDeps = defaultDeps()) {
    this.history = new KeptCopies(deps, {
      concurrency: POSITIONING_HISTORY_CONCURRENCY,
      keepS: POSITIONING_HISTORY_KEEP_S,
      parse: (raw) => {
        const parsed = positioningHistoryCopySchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      failure: 'Perps positioning: the history could not be read',
    });
    // Coins have their own gate: one coin's slow read must not hold the page's history behind it.
    this.coins = new KeptCopies(deps, {
      concurrency: POSITIONING_HISTORY_CONCURRENCY,
      keepS: POSITIONING_HISTORY_KEEP_S,
      parse: (raw) => {
        const parsed = positioningCoinCopySchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      failure: 'Perps positioning: a coin history could not be read',
    });
  }

  public static getInstance(): PerpsPositioningService {
    if (!PerpsPositioningService.instance) PerpsPositioningService.instance = new PerpsPositioningService();
    return PerpsPositioningService.instance;
  }

  /** `PERPS_POSITIONING_ENABLED=false` switches the loop's derived copies and the four routes off. */
  public static enabled(): boolean {
    return enabledUnlessFalseEnv('PERPS_POSITIONING_ENABLED');
  }

  /**
   * The serialized answer for a window, built once per set of copies. Null when the page is switched off or
   * nothing at all can be shown (no copy of the book and no stored hour): a 503 that says "warming".
   */
  public async get(hours: PositioningHours): Promise<SerializedAnswer | null> {
    if (!PerpsPositioningService.enabled()) return null;
    const [aggregate, members, snapshot] = await Promise.all([this.deps.copies.getAggregate(), this.deps.copies.getMembers(), this.deps.snapshot()]);
    const history = await this.historyCopy(hours);

    const now = this.deps.now();
    const stale = [aggregatePart(aggregate, now), membersPart(members, now)].map((part) => (part.status === 'stale' ? 1 : 0));
    const key = [aggregate?.updatedAt ?? 'none', members?.readAt ?? 'none', history?.computedAt ?? 'none', snapshot ? `${snapshot.seq}.${snapshot.rev}` : 'none', ...stale].join('-');
    const kept = this.held.get(hours);
    if (kept?.key === key && !this.historyTurnedStale(history, now)) return kept.answer;

    const answer = buildPositioning({ aggregate, members, history, snapshot }, hours, now);
    if (answer.totals.status === 'unavailable' && answer.history.status === 'unavailable') return null;
    const flagged = answer.history.reasons.includes(PERPS_REASON.POSITIONING_HISTORY_STALE) ? '-stale' : '';
    const serialized: SerializedAnswer = {
      etag: `W/"perps-positioning-${hours}-${key}${flagged}"`,
      json: `{"success":true,"data":${JSON.stringify(answer)}}`,
    };
    this.held.set(hours, { key, answer: serialized });
    return serialized;
  }

  /** Whether the copy of the stored hours has become `stale` since the held answer was built (its key does not change with time). */
  private historyTurnedStale(history: PositioningHistoryCopy | null, now: number): boolean {
    return history !== null && now - history.computedAt > 2 * POSITIONING_HISTORY_TTL_S * 1000;
  }

  /** The stored hours of the window: a kept copy while it is younger than its TTL, else one bounded read. */
  private async historyCopy(hours: PositioningHours): Promise<PositioningHistoryCopy | null> {
    const key = positioningHistoryKey(hours);
    return this.history.serve(key, POSITIONING_HISTORY_TTL_S, key, { hours }, async () => {
      const computedAt = this.deps.now();
      const toHourMs = positioningLastHour(computedAt);
      const rows = await this.deps.repository.readHistory(windowStart(toHourMs, hours), toHourMs, { timeoutMs: POSITIONING_HISTORY_TIMEOUT_MS });
      return new Map([[key, { computedAt, toHourMs, rows }]]);
    });
  }

  /**
   * What the cohort holds on one coin now: the page's own row of the coin and its rank, from the loop's copy (never a
   * read of the table, never an upstream call). The market must be in the market list (404 otherwise, before any key
   * exists); a HIP-3 market answers `unavailable` (the cohort is native only) without reading anything.
   */
  public async getMarket(input: string): Promise<PositioningCoinResult> {
    if (!PerpsPositioningService.enabled()) return { kind: 'unavailable' };
    const known = await this.deps.known();
    if (!known) return { kind: 'warming' };
    const resolved = known.resolve(input);
    if (!resolved) return { kind: 'unknown' };
    const { market } = resolved;

    const [aggregate, snapshot] = await Promise.all([market.includes(':') ? null : this.deps.copies.getAggregate(), this.deps.snapshot()]);
    const now = this.deps.now();
    const stale = aggregatePart(aggregate, now).status === 'stale' ? '-stale' : '';
    const key = `${aggregate?.updatedAt ?? 'none'}-${snapshot ? `${snapshot.seq}.${snapshot.rev}` : 'none'}${stale}`;
    const kept = this.heldMarkets.get(market);
    if (kept?.key === key) return { kind: 'ok', answer: kept.answer };

    const answer: SerializedAnswer = {
      etag: `W/"perps-positioning-market-${market}-${key}"`,
      json: `{"success":true,"data":${JSON.stringify(buildPositioningMarket(aggregate, snapshot, market, now))}}`,
    };
    this.heldMarkets.set(market, { key, answer });
    return { kind: 'ok', answer };
  }

  /** One coin's history over a window. The market must be in the market list (404 otherwise, before any key or read exists). */
  public async getCoin(input: string, hours: PositioningHours): Promise<PositioningCoinResult> {
    if (!PerpsPositioningService.enabled()) return { kind: 'unavailable' };
    const known = await this.deps.known();
    if (!known) return { kind: 'warming' };
    const resolved = known.resolve(input);
    if (!resolved) return { kind: 'unknown' };
    const { market } = resolved;

    // The cohort's positions are read on native perpetuals only: a HIP-3 market (`dex:TICKER`) has none, and no read is made for it.
    if (market.includes(':')) {
      const answer = buildPositioningCoinNotCovered(market, hours, this.deps.now());
      return { kind: 'ok', answer: { etag: `W/"perps-positioning-coin-${market}-${hours}-not-covered"`, json: `{"success":true,"data":${JSON.stringify(answer)}}` } };
    }

    const key = positioningCoinKey(market, hours);
    const copy = await this.coins.serve(key, POSITIONING_COIN_TTL_S, key, { market, hours }, async () => {
      const computedAt = this.deps.now();
      const toHourMs = positioningLastHour(computedAt);
      const rows = await this.deps.repository.readCoinHours(market, windowStart(toHourMs, hours), toHourMs, { timeoutMs: POSITIONING_HISTORY_TIMEOUT_MS });
      return new Map([[key, { computedAt, toHourMs, rows }]]);
    });
    if (!copy) return { kind: 'unavailable' };
    const answer = buildPositioningCoin(copy, market, hours, this.deps.now());
    const stale = answer.series.reasons.includes(PERPS_REASON.POSITIONING_HISTORY_STALE) ? '-stale' : '';
    return {
      kind: 'ok',
      answer: { etag: `W/"perps-positioning-coin-${market}-${hours}-${copy.computedAt}${stale}"`, json: `{"success":true,"data":${JSON.stringify(answer)}}` },
    };
  }
}

export { POSITIONING_COPY_KEEP_S };
