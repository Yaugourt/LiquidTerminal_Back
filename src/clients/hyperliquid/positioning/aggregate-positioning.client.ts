import { BaseApiService, HttpApiError } from '../../../core/base.api.service';
import { CircuitBreakerService } from '../../../core/circuit.breaker.service';
import { redisService } from '../../../core/redis.service';
import { prismaHistorical } from '../../../core/prisma.historical.service';
import {
  POSITIONING_COHORT_CAP,
  POSITIONING_COPY_KEEP_S,
  POSITIONING_DB_WRITE_EVERY_MS,
  POSITIONING_FALLBACK_MAX_WEIGHT,
  POSITIONING_LAST_KEY,
  POSITIONING_LIST_SIZE,
  POSITIONING_MEMBERS_KEY,
} from '../../../constants/perps.positioning';
import type { MembersCopy } from '../../../contracts/perps/positioning';
import { PositioningRepository } from '../../../repositories/prisma/positioning.repository';
import { withDistributedLock } from '../../../utils/distributedLock';
import { hyperliquidWeightMeter } from '../../../utils/hyperliquid-weight-meter';
import { enabledUnlessFalseEnv } from '../../../utils/env';
import { HyperliquidBudgetError } from '../../../utils/hyperliquid-weight-budget';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { hourStartOf } from '../../../services/perps/perps.market-hourly';
import {
  coinHourRows,
  memberRows,
  openPositions,
  pickCohort,
  type CohortPick,
} from '../../../services/positioning/positioning.derive';
import { positionsCopy } from '../../../services/positioning/positioning.positions';
import { POSITIONING_POSITIONS_KEY } from '../../../constants/traders.exposure';
import { TopTradersService } from '../../../services/toptraders/toptraders.service';
import { readNativeVolumes } from '../../../services/positioning/positioning.native-volume.service';
import { HypeDexerInfoClient, viaInfoProxy } from '../../hypedexer/rest/info/info.client';
import {
  AggregatePositioning,
  ClearinghouseState,
  CoinPositioning,
  PositioningError,
  PositioningHistoryPoint,
} from '../../../types/positioning.types';

const HL_API_URL = (process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info';

const CACHE_KEY = 'positioning:aggregate';
const UPDATE_CHANNEL = 'positioning:updated';
const LOCK_KEY = 'poll:aggregate-positioning';
const LOCK_TTL = 50;
const UPDATE_INTERVAL = 60000;
// TTL outlives the poll cycle so the scheduled poll always rewrites the key
// before it expires, avoiding a cold window that triggers on-demand refreshes.
const CACHE_TTL = 120;

/** The key the page's switch is read from: it gates what is derived from a tick, never the tick itself. */
const PAGE_SWITCH = 'PERPS_POSITIONING_ENABLED';
/**
 * Concurrent clearinghouseState calls. HypeDexer's /info (3 credits a call, no
 * Hyperliquid weight) takes the bursts of every HypeDexer caller on one key
 * (~25-30 requests/s), so the fan-out stays small; the proxy client also caps
 * its calls in flight and waits out a 429's Retry-After.
 */
const FANOUT_CONCURRENCY = 4;

/**
 * Run `fn` over `items` with at most `limit` in flight; never rejects (settled
 * per item). Once an item fails with an error `abortOn` accepts, no further
 * item starts and `aborted` is set.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
  abortOn: (error: unknown) => boolean = () => false
): Promise<{ results: Array<{ ok: true; value: R } | { ok: false }>; aborted: boolean }> {
  const out: Array<{ ok: true; value: R } | { ok: false }> = new Array(items.length);
  let cursor = 0;
  let aborted = false;
  const worker = async (): Promise<void> => {
    while (!aborted && cursor < items.length) {
      const i = cursor++;
      try {
        out[i] = { ok: true, value: await fn(items[i]) };
      } catch (error) {
        out[i] = { ok: false };
        if (abortOn(error)) aborted = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return { results: out, aborted };
}

/** The fallback read was not made: the minute's Hyperliquid weight is already over `POSITIONING_FALLBACK_MAX_WEIGHT`. */
class FallbackSkipped extends Error {
  constructor(weight: number) {
    super(`Hyperliquid fallback skipped: ${weight} of the minute's weight is already spent`);
    this.name = 'FallbackSkipped';
  }
}

/**
 * Hyperliquid answered 429 (the fallback path; the proxy's own 429s are waited out), the fallback was skipped
 * because the budget is nearly spent, or our own cap refused the read: the backend's /info weight budget is spent. The
 * cycle stops: a cohort read in part is never published as a whole one.
 */
const isRateLimited = (error: unknown): boolean =>
  error instanceof FallbackSkipped ||
  error instanceof HyperliquidBudgetError ||
  (error instanceof HttpApiError && error.isRateLimited);

/**
 * Aggregate positioning poller.
 *
 * Every cycle it takes the smart-money cohort (union of the top traders by
 * volume and by PnL, already cached by TopTradersService), fans out
 * Hyperliquid `clearinghouseState` for each, and sums every open position's
 * notional into per-coin long/short totals. The heavy fan-out lives here on
 * the server, cached, so the browser reads one small snapshot.
 *
 * Read through HypeDexer's /info (breaker `hypedexer-info`), Hyperliquid's
 * public /info as the fallback (breaker id `positioning`).
 */
export class AggregatePositioningClient extends BaseApiService {
  private static instance: AggregatePositioningClient;

  private circuitBreaker: CircuitBreakerService;
  private topTraders: TopTradersService;
  private pollingTimeout: NodeJS.Timeout | null = null;
  private pollingStopped = true;
  private consecutiveFailures = 0;
  private readonly positioning = new PositioningRepository();
  /**
   * The slot (`POSITIONING_DB_WRITE_EVERY_MS` wide, aligned on the epoch, so on the hour) whose database rows were
   * last written by this instance, or null. In-process: see `POSITIONING_DB_WRITE_EVERY_MS` for several instances.
   */
  private lastDbWriteSlot: number | null = null;

  private constructor() {
    super(HL_API_URL);
    this.circuitBreaker = CircuitBreakerService.getInstance('positioning');
    this.topTraders = TopTradersService.getInstance();
  }

  public static getInstance(): AggregatePositioningClient {
    if (!AggregatePositioningClient.instance) {
      AggregatePositioningClient.instance = new AggregatePositioningClient();
    }
    return AggregatePositioningClient.instance;
  }

  public startPolling(): void {
    if (!this.pollingStopped) {
      logDeduplicator.warn('Aggregate positioning polling already started');
      return;
    }
    this.pollingStopped = false;
    void this.tick();
  }

  public stopPolling(): void {
    this.pollingStopped = true;
    if (this.pollingTimeout) {
      clearTimeout(this.pollingTimeout);
      this.pollingTimeout = null;
    }
  }

  /** Self-rescheduling poll loop with exponential backoff on repeated failure. */
  private async tick(): Promise<void> {
    if (this.pollingStopped) return;
    try {
      await this.updatePositioning();
      this.consecutiveFailures = 0;
    } catch (err) {
      this.consecutiveFailures += 1;
      logDeduplicator.error('Error in aggregate positioning polling:', {
        error: err instanceof Error ? err.message : String(err),
        consecutiveFailures: this.consecutiveFailures,
      });
    }
    if (this.pollingStopped) return;
    const multiplier = Math.min(Math.pow(2, this.consecutiveFailures), 10);
    this.pollingTimeout = setTimeout(() => void this.tick(), UPDATE_INTERVAL * multiplier);
  }

  /**
   * The cohort: the top traders by volume, then by PnL, deduped and capped (`POSITIONING_COHORT_CAP`), each with
   * the list(s) it is on and the figures the lists gave. Two reads of a copy the top-trader poller keeps, and the
   * Redis copy of the candidates' native volume (no upstream call): a wallet with no native volume is left out.
   */
  private async getCohort(): Promise<CohortPick[]> {
    const [byVolume, byPnl, native] = await Promise.all([
      this.topTraders.getTopTraders({ sort: 'volume', limit: POSITIONING_LIST_SIZE }),
      this.topTraders.getTopTraders({ sort: 'pnl_pos', limit: POSITIONING_LIST_SIZE }),
      readNativeVolumes({ get: (key) => redisService.get(key) }, Date.now()),
    ]);
    return pickCohort(byVolume.data, byPnl.data, POSITIONING_COHORT_CAP, native ?? undefined);
  }

  /**
   * One wallet's state through HypeDexer's /info (same payload, `time` ~0.5 s
   * older), from Hyperliquid (weight 2) when the proxy fails, unless the
   * minute's weight is already over `POSITIONING_FALLBACK_MAX_WEIGHT`. Only a
   * Hyperliquid 429 or that skip aborts the cycle (see `isRateLimited`).
   */
  private async getClearinghouseState(address: string): Promise<ClearinghouseState> {
    return viaInfoProxy<ClearinghouseState>(
      'clearinghouseState',
      () => HypeDexerInfoClient.getInstance().clearinghouseState(address),
      () => {
        // The fallback spends Hyperliquid weight (2 a wallet) that the live pollers share. Above the line the
        // whole cycle is skipped, as for a 429, instead of pushing them into one.
        const spent = hyperliquidWeightMeter.runningWeight();
        if (spent > POSITIONING_FALLBACK_MAX_WEIGHT) throw new FallbackSkipped(spent);
        return this.circuitBreaker.execute(() =>
          this.post<ClearinghouseState>('', { type: 'clearinghouseState', user: address })
        );
      }
    );
  }

  /** Fold every cohort member's open positions into per-coin long/short notionals. */
  private aggregate(states: ClearinghouseState[], readAt: number): AggregatePositioning {
    const byCoin = new Map<string, CoinPositioning>();

    for (const state of states) {
      for (const position of openPositions(state)) {
        let row = byCoin.get(position.coin);
        if (!row) {
          row = {
            coin: position.coin,
            longNotional: 0,
            shortNotional: 0,
            netNotional: 0,
            longCount: 0,
            shortCount: 0,
            traderCount: 0,
          };
          byCoin.set(position.coin, row);
        }
        if (position.long) {
          row.longNotional += position.notional;
          row.longCount += 1;
        } else {
          row.shortNotional += position.notional;
          row.shortCount += 1;
        }
        row.traderCount += 1;
      }
    }

    let longTotal = 0;
    let shortTotal = 0;
    const coins = [...byCoin.values()].map((row) => {
      row.netNotional = row.longNotional - row.shortNotional;
      longTotal += row.longNotional;
      shortTotal += row.shortNotional;
      return row;
    });
    // Most-positioned markets first, by gross exposure.
    coins.sort((a, b) => b.longNotional + b.shortNotional - (a.longNotional + a.shortNotional));

    const gross = longTotal + shortTotal;
    return {
      coins,
      totals: {
        longNotional: longTotal,
        shortNotional: shortTotal,
        netNotional: longTotal - shortTotal,
        longShare: gross > 0 ? longTotal / gross : 0,
      },
      tradersScanned: states.length,
      cohortSize: 0, // filled by the caller (states already dropped the non-answering ones)
      updatedAt: new Date(readAt).toISOString(),
    };
  }

  /** Rebuild the snapshot from upstream and cache it. Lock-guarded for multi-instance. */
  private async updatePositioning(): Promise<void> {
    const executed = await withDistributedLock(LOCK_KEY, LOCK_TTL, async () => {
      const cohort = await this.getCohort();
      if (cohort.length === 0) {
        throw new Error('Empty top-trader cohort; cannot build positioning');
      }

      // When the reads start: they may wait for weight, and a figure is never dated later than it was true.
      const readAt = Date.now();
      const { results, aborted } = await mapWithConcurrency(
        cohort,
        FANOUT_CONCURRENCY,
        (pick) => this.getClearinghouseState(pick.address),
        isRateLimited
      );
      if (aborted) {
        // The whole backend shares Hyperliquid's weight budget (1,200 a
        // minute per IP): the rest of an 80-call fan-out would only spend
        // more of it and push the live pollers into 429s. Keep the last
        // snapshot, try again next cycle.
        logDeduplicator.warn('Aggregate positioning cycle skipped: Hyperliquid rate limited the fan-out, or its weight budget is nearly spent');
        return;
      }
      const read = results.flatMap((r, i) => (r.ok ? [{ pick: cohort[i], state: r.value }] : []));
      const states = read.map((entry) => entry.state);
      if (states.length === 0) {
        throw new Error('All clearinghouseState fetches failed');
      }

      const snapshot = this.aggregate(states, readAt);
      snapshot.cohortSize = cohort.length;
      const serialized = JSON.stringify(snapshot);

      await redisService.set(CACHE_KEY, serialized, CACHE_TTL);
      await redisService.publish(
        UPDATE_CHANNEL,
        JSON.stringify({ type: 'DATA_UPDATED', timestamp: Date.now() })
      );

      // Persist an hourly point so the net bias can be charted over time. There
      // is no upstream history for open-position state, so we build it here.
      await this.persistSnapshot(snapshot);

      // Everything below is derived from the states this tick already holds: no further upstream call.
      await this.publishDerived(snapshot, serialized, cohort, read);
    }, { renew: true });

    if (!executed) {
      logDeduplicator.info('Aggregate positioning update skipped - another instance holds the lock');
    }
  }

  /**
   * What the positioning page keeps from a tick, after the loop's own outputs (the 120 s copy and the hourly
   * snapshot row) are safely written. Each part is isolated: one that fails is logged and the others still run,
   * and none can fail the tick, so the page's extras never cost the loop what it already delivered.
   *
   * The 24 h copy is always written: the old routes fall back on it when the 120 s copy expires, instead of
   * building a snapshot from a request. The rest follows the page's switch (`PERPS_POSITIONING_ENABLED`).
   *
   * The two Redis copies are written on every tick (cheap, and the page reads them live). The two database writes
   * run at most once per `POSITIONING_DB_WRITE_EVERY_MS` slot and at the first tick of each slot (so of every new
   * hour), because each rewrites rows: the hour keeps the last reading written, at most 5 minutes old at the hour's
   * end. A slot counts as written only when both statements succeeded, so a failure is tried again at the next tick.
   */
  private async publishDerived(
    snapshot: AggregatePositioning,
    serialized: string,
    cohort: readonly CohortPick[],
    read: ReadonlyArray<{ pick: CohortPick; state: ClearinghouseState }>
  ): Promise<void> {
    await this.isolated('the 24 h copy', () => redisService.set(POSITIONING_LAST_KEY, serialized, POSITIONING_COPY_KEEP_S));
    if (!enabledUnlessFalseEnv(PAGE_SWITCH)) return;

    const readAt = Date.parse(snapshot.updatedAt);
    await this.isolated('the members copy', () => {
      const copy: MembersCopy = { readAt, cohortSize: cohort.length, rows: memberRows(read) };
      return redisService.set(POSITIONING_MEMBERS_KEY, JSON.stringify(copy), POSITIONING_COPY_KEEP_S);
    });

    await this.isolated('the positions copy', () => redisService.set(POSITIONING_POSITIONS_KEY, JSON.stringify(positionsCopy(readAt, cohort.length, read)), POSITIONING_COPY_KEEP_S));

    const slot = Math.floor(readAt / POSITIONING_DB_WRITE_EVERY_MS);
    if (slot === this.lastDbWriteSlot) return;
    const hour = hourStartOf(readAt);
    const cohortWritten = await this.isolated('the hour\'s cohort', () => this.positioning.setCohort(hour, cohort.map((pick) => pick.address)));
    const coinsWritten = await this.isolated('the hour\'s coin rows', () => this.positioning.replaceCoinHour(hour, coinHourRows(snapshot)));
    if (cohortWritten && coinsWritten) this.lastDbWriteSlot = slot;
  }

  /** Runs one derived write; a failure (a lost Redis, a missing table) is a warning, never an error of the tick. Says whether it succeeded. */
  private async isolated(what: string, write: () => Promise<unknown>): Promise<boolean> {
    try {
      await write();
      return true;
    } catch (err) {
      logDeduplicator.warn('Positioning: a derived write failed, the loop goes on (best-effort)', {
        what,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * The last snapshot the loop built, never a new one: the 120 s copy while it lives, else the 24 h copy (a
   * provider outage longer than two minutes shows the last reading, its `updatedAt` says how old it is). A
   * request used to build a snapshot itself when both were missing, 80 upstream calls from a handler; now it
   * answers "not available yet" until the loop's next tick writes one.
   */
  public async getPositioning(): Promise<AggregatePositioning> {
    for (const key of [CACHE_KEY, POSITIONING_LAST_KEY]) {
      const cached = await redisService.get(key);
      if (cached) return JSON.parse(cached) as AggregatePositioning;
    }
    throw new PositioningError('Aggregate positioning is not available yet', 503, 'POSITIONING_WARMING');
  }

  /**
   * Best-effort hourly persistence of the net bias. A missing table (migration
   * not yet applied) or any DB hiccup must never break the live feature, so
   * every failure is swallowed with a warning.
   */
  private async persistSnapshot(snap: AggregatePositioning): Promise<void> {
    try {
      const hour = new Date(snap.updatedAt);
      hour.setUTCMinutes(0, 0, 0);
      const row = {
        longNotional: snap.totals.longNotional,
        shortNotional: snap.totals.shortNotional,
        netNotional: snap.totals.netNotional,
        longShare: snap.totals.longShare,
        tradersScanned: snap.tradersScanned,
      };
      await prismaHistorical.positioningSnapshot.upsert({
        where: { time: hour },
        create: { time: hour, ...row },
        update: row,
      });
    } catch (err) {
      logDeduplicator.warn('Positioning snapshot persist skipped (best-effort)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Net-bias history over the last `hours`, oldest first. Returns [] if the
   * table does not exist yet (pre-migration) or on any read error.
   */
  public async getHistory(hours: number): Promise<PositioningHistoryPoint[]> {
    try {
      const since = new Date(Date.now() - hours * 3_600_000);
      const rows = await prismaHistorical.positioningSnapshot.findMany({
        where: { time: { gte: since } },
        orderBy: { time: 'asc' },
      });
      return rows.map((r) => ({
        time: r.time.getTime(),
        longNotional: Number(r.longNotional),
        shortNotional: Number(r.shortNotional),
        netNotional: Number(r.netNotional),
        longShare: Number(r.longShare),
      }));
    } catch (err) {
      logDeduplicator.warn('Positioning history unavailable (best-effort)', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }
}
