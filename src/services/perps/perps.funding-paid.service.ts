import { HypeDexerFundingClient } from '../../clients/hypedexer/rest/funding/funding.client';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidSeriesClient } from '../../clients/hyperliquid/perp/perp.series.client';
import {
  FUNDING_PAID_FAILED_RETRY_MS,
  FUNDING_PAID_HIP3_CALLS_PER_PASS,
  FUNDING_PAID_HIP3_LOCK,
  FUNDING_PAID_HIP3_SPACING_MS,
  FUNDING_PAID_LOCK_TTL_S,
  FUNDING_PAID_MAX_CONSECUTIVE_FAILURES,
  FUNDING_PAID_MAX_GAP_HOURS,
  FUNDING_PAID_NATIVE_CALLS_PER_PASS,
  FUNDING_PAID_NATIVE_LOCK,
  FUNDING_PAID_NATIVE_SPACING_MS,
  FUNDING_PAID_SOURCE_HYPEDEXER,
  FUNDING_PAID_SOURCE_HYPERLIQUID,
  FUNDING_PAID_TICK_MS,
} from '../../constants/perps.funding-paid';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { enabledOnlyIfTrueEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import {
  isDue,
  latestPaidHour,
  paidCandidates,
  paidRowsOf,
  parsePayments,
  tailOf,
  tailWindow,
  type PaidCandidate,
  type Payment,
  type TailWindow,
} from './perps.funding-paid';
import { HOUR_MS } from './perps.history';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** How a loop reads the payments of one market: failures throw, an empty list is an answer. */
export type PaymentReader = (candidate: PaidCandidate, window: TailWindow) => Promise<Payment[]>;

/** What one loop is made of: who it reads, how it is spaced and bounded, and how it reads a market. */
export interface PaidLoopConfig {
  name: 'hypedexer' | 'hyperliquid';
  lockKey: string;
  source: string;
  /** The markets this loop is responsible for, from the candidates of the snapshot. */
  owns: (candidate: PaidCandidate) => boolean;
  /** Calls one pass makes at most; the rest waits for the next tick. */
  callsPerPass: number;
  /** Pause between two calls (ms). */
  spacingMs: number;
  read: PaymentReader;
  /** Whether the upstream may be called now (the Hyperliquid weight gate); a loop with none always may. */
  hasRoom?: () => boolean;
}

/** What a loop leans on. Every one has a default; the tests give fakes. */
export interface PaidLoopDeps {
  snapshots: { get(): Promise<PerpsSnapshot | null> };
  repository: Pick<PerpMarketHourlyRepository, 'readLastPaidHours' | 'upsertPaidHours'>;
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const defaultDeps = (): PaidLoopDeps => ({
  snapshots: PerpsSnapshotService.getInstance(),
  repository: new PerpMarketHourlyRepository(),
  lock: withDistributedLock,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
});

/** What a pass did, for its log line. */
interface PassCounts {
  /** Calls made; each costs 2 credits + 1 per 10 rows at HypeDexer, 20 weight + 1 per 20 rows at Hyperliquid. */
  calls: number;
  /** Rates stored and payments read. */
  stored: number;
  rows: number;
  empty: number;
  failed: number;
  invalid: number;
  /** Calls not made because the weight had no room. */
  deferred: number;
  /** Markets due that this pass did not reach (its budget was spent). */
  left: number;
}

/**
 * One loop of the tail reads: it keeps the newest paid rates of the markets it owns in `perp_market_hourly`.
 *
 * - Every minute it looks whether the newest payment (`latestPaidHour`) is already read in this process; once
 *   it is, a tick ends at once (no lock, no query). Otherwise, under a lock one instance holds, it asks the
 *   table for each market's newest paid hour, works out which markets are behind (`isDue`) and reads each one's
 *   missing hours (`tailWindow`: at most the plan's tail, oldest first, so a long gap is filled over the next
 *   passes), one call per market, `spacingMs` apart, at most `callsPerPass` calls per pass.
 * - A call that returns payments is stored at once (`upsertPaidHours`: it never erases a sampled rate nor the
 *   open interest of a row that exists, and creates a row with the funding columns only when the sampler has none).
 * - A call that fails leaves the table untouched; its market is left alone for 10 minutes and the hour stays open;
 *   five failures in a row end the pass. An empty answer is not a failure: the market is asked again for the next payment.
 * - A loop with a weight gate makes no call while the minute is over the ceiling (BK-L-28); the pass stops and
 *   the next tick looks again.
 * - Never started by a request, and never started unless `PERPS_FUNDING_PAID_ENABLED=true`.
 */
export class FundingPaidLoop {
  private running = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  /** The newest payment this process has read every market up to; a tick for the same one does nothing. */
  private completedFor = 0;
  /** Markets whose last call failed, with the time they may be asked again: until then the hour is not complete. */
  private readonly failedUntil = new Map<string, number>();
  /** Markets whose last answer had nothing, with the newest payment it was for: not asked again for that one. */
  private readonly emptyFor = new Map<string, number>();

  constructor(
    private readonly config: PaidLoopConfig,
    private readonly deps: PaidLoopDeps = defaultDeps()
  ) {}

  public start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), FUNDING_PAID_TICK_MS);
    this.timer.unref?.();
  }

  public stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at what is due. Public for the tests; never throws. */
  public async tick(): Promise<void> {
    if (this.running) return;
    const latest = latestPaidHour(this.deps.now());
    if (this.completedFor >= latest) return;
    this.running = true;
    try {
      const snapshot = await this.deps.snapshots.get();
      if (!snapshot) return;
      const candidates = paidCandidates(snapshot.perps).filter((candidate) => this.config.owns(candidate));
      if (candidates.length === 0) return;
      await this.deps.lock(this.config.lockKey, FUNDING_PAID_LOCK_TTL_S, () => this.pass(candidates, latest), { renew: true });
    } catch (error) {
      logDeduplicator.error('Perps funding paid: a pass failed', { loop: this.config.name, error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.running = false;
    }
  }

  private async pass(candidates: PaidCandidate[], latest: number): Promise<void> {
    const startedAt = this.deps.now();
    const counts: PassCounts = { calls: 0, stored: 0, rows: 0, empty: 0, failed: 0, invalid: 0, deferred: 0, left: 0 };
    let failuresInARow = 0;
    let lastError: string | null = null;
    let aborted = false;
    let allRead = true;
    try {
      const lastPaid = await this.deps.repository.readLastPaidHours(latest - (FUNDING_PAID_MAX_GAP_HOURS - 1) * HOUR_MS);
      const due = candidates.filter((candidate) => isDue(candidate, lastPaid.get(candidate.id) ?? null, latest));
      for (const candidate of due) {
        if (this.stopped) {
          aborted = true;
          allRead = false;
          break;
        }
        if (this.emptyFor.get(candidate.id) === latest) continue;
        if ((this.failedUntil.get(candidate.id) ?? 0) > this.deps.now()) {
          allRead = false;
          continue;
        }
        if (counts.calls >= this.config.callsPerPass) {
          counts.left++;
          allRead = false;
          continue;
        }
        if (this.config.hasRoom && !this.config.hasRoom()) {
          counts.deferred++;
          allRead = false;
          break;
        }
        const window = tailWindow(lastPaid.get(candidate.id) ?? null, latest, tailOf(candidate));
        if (window === null) continue;
        if (counts.calls > 0) await this.deps.sleep(this.config.spacingMs);
        counts.calls++;
        try {
          const { payments, invalid } = parsePayments(await this.config.read(candidate, window));
          failuresInARow = 0;
          counts.invalid += invalid;
          counts.rows += payments.length;
          const rows = paidRowsOf(candidate, payments, window, this.config.source);
          if (rows.length === 0) {
            // Nothing upstream for those hours (a market the indexer does not know yet): asked again for the next payment.
            counts.empty++;
            this.emptyFor.set(candidate.id, latest);
            continue;
          }
          counts.stored += await this.deps.repository.upsertPaidHours(rows);
          // A gap longer than the tail is filled by the next ticks, oldest hours first.
          if (window.lastHour < latest) allRead = false;
        } catch (error) {
          counts.failed++;
          failuresInARow++;
          lastError = error instanceof Error ? error.message : String(error);
          this.failedUntil.set(candidate.id, this.deps.now() + FUNDING_PAID_FAILED_RETRY_MS);
          allRead = false;
          if (failuresInARow >= FUNDING_PAID_MAX_CONSECUTIVE_FAILURES) {
            aborted = true;
            break;
          }
        }
      }
    } catch (error) {
      // The table could not be read or written: nothing was stored by this step, the next tick looks again.
      counts.failed++;
      lastError = error instanceof Error ? error.message : String(error);
      allRead = false;
    } finally {
      // Only a pass that read every market it was due to complete the hour; a market that failed or was cut by the budget is retried by the next tick.
      if (allRead) this.completedFor = latest;
      this.report(counts, aborted, lastError, startedAt, this.deps.now());
    }
  }

  private report(counts: PassCounts, aborted: boolean, lastError: string | null, startedAt: number, endedAt: number): void {
    if (counts.calls + counts.deferred + counts.failed === 0) return;
    const fields = { loop: this.config.name, ...counts, ms: endedAt - startedAt };
    if (counts.failed > 0) {
      logDeduplicator.warn(aborted ? 'Perps funding paid: pass ended early, the upstream keeps failing' : 'Perps funding paid: some reads failed, they are retried', { ...fields, lastError });
    } else {
      logDeduplicator.info('Perps funding paid: pass done', fields);
    }
  }
}

/** The HypeDexer rows are the same `{ time, fundingRate }` as Hyperliquid's. */
interface HypeDexerFunding {
  getFundingHistory(params: { coin: string; startTime?: string; endTime?: string; limit?: number }): Promise<unknown>;
}
interface HyperliquidFunding {
  fundingHistory(coin: string, startTime: number, endTime?: number): Promise<Payment[]>;
}

/**
 * How each upstream is read. HypeDexer (native markets) answers one call per market with the rows of the
 * hours asked for (`limit` is the tail, a second bound); Hyperliquid (HIP-3 markets, which the indexer answers
 * empty for) takes the market as the snapshot names it (`xyz:SOXL`). Both go through the clients that meter every
 * call: the credits from HypeDexer's cost header, the weight from the Hyperliquid meter.
 */
export function paymentReaders(
  provider: HypeDexerFunding = HypeDexerFundingClient.getInstance(),
  hyperliquid: HyperliquidFunding = HyperliquidSeriesClient.getInstance()
): { native: PaymentReader; hip3: PaymentReader } {
  return {
    native: async (candidate, window) =>
      parseProviderRows(await provider.getFundingHistory({ coin: candidate.id, startTime: String(window.startTime), endTime: String(window.endTime), limit: tailOf(candidate) })),
    hip3: (candidate, window) => hyperliquid.fundingHistory(candidate.id, window.startTime, window.endTime),
  };
}

/** The provider's answer as a list of rows (`parsePayments` checks each row): anything else is an error, not an empty answer. */
function parseProviderRows(payload: unknown): Payment[] {
  if (!Array.isArray(payload)) throw new Error('Unexpected fundingHistory payload');
  return payload as Payment[];
}

/**
 * The two loops of the paid funding rates (R-F1: the native markets through HypeDexer, R-F2: the HIP-3 markets
 * through Hyperliquid), registered with the client initializer (`startPolling` / `stopPolling`). Off unless
 * `PERPS_FUNDING_PAID_ENABLED=true`: off, no loop exists and no call is ever made.
 */
export class PerpsFundingPaidService {
  private static instance: PerpsFundingPaidService;

  private loops: FundingPaidLoop[] | null = null;

  constructor(
    private readonly readers?: { native: PaymentReader; hip3: PaymentReader },
    private readonly deps?: PaidLoopDeps,
    private readonly hasRoom: () => boolean = hyperliquidHasRoom
  ) {}

  public static getInstance(): PerpsFundingPaidService {
    if (!PerpsFundingPaidService.instance) PerpsFundingPaidService.instance = new PerpsFundingPaidService();
    return PerpsFundingPaidService.instance;
  }

  public static enabled(): boolean {
    return enabledOnlyIfTrueEnv('PERPS_FUNDING_PAID_ENABLED');
  }

  /** The loops and the clients they read through, built the first time they are needed: with the switch off nothing here is ever built. */
  private build(): FundingPaidLoop[] {
    const readers = this.readers ?? paymentReaders();
    this.loops ??= [
      new FundingPaidLoop(
        {
          name: 'hypedexer',
          lockKey: FUNDING_PAID_NATIVE_LOCK,
          source: FUNDING_PAID_SOURCE_HYPEDEXER,
          owns: (candidate) => candidate.tier === 'native',
          callsPerPass: FUNDING_PAID_NATIVE_CALLS_PER_PASS,
          spacingMs: FUNDING_PAID_NATIVE_SPACING_MS,
          read: readers.native,
        },
        this.deps
      ),
      new FundingPaidLoop(
        {
          name: 'hyperliquid',
          lockKey: FUNDING_PAID_HIP3_LOCK,
          source: FUNDING_PAID_SOURCE_HYPERLIQUID,
          owns: (candidate) => candidate.tier !== 'native',
          callsPerPass: FUNDING_PAID_HIP3_CALLS_PER_PASS,
          spacingMs: FUNDING_PAID_HIP3_SPACING_MS,
          read: readers.hip3,
          hasRoom: this.hasRoom,
        },
        this.deps
      ),
    ];
    return this.loops;
  }

  public startPolling(): void {
    if (!PerpsFundingPaidService.enabled()) {
      logDeduplicator.info('Perps funding paid reads disabled (set PERPS_FUNDING_PAID_ENABLED=true to enable)');
      return;
    }
    for (const loop of this.build()) loop.start();
    logDeduplicator.info('Perps funding paid reads started', { everyS: FUNDING_PAID_TICK_MS / 1000 });
  }

  public stopPolling(): void {
    for (const loop of this.loops ?? []) loop.stop();
  }
}
