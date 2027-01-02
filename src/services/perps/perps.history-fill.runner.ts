import {
  HISTORY_FILL_ENDED_TTL_S,
  HISTORY_FILL_FIRST_DELAY_MS,
  HISTORY_FILL_HEARTBEAT_MS,
  HISTORY_FILL_LOCK_TTL_S,
  HISTORY_FILL_MAX_CONSECUTIVE_FAILURES,
  HISTORY_FILL_ROUNDS,
  HISTORY_FILL_ROUND_PAUSE_MS,
  HISTORY_FILL_RUNNING_TTL_S,
  HISTORY_FILL_TICK_MS,
  HISTORY_FILL_WRITE_EVERY_MS,
} from '../../constants/perps.history-fill';
import type { HistoryFill, HistoryFillKind } from '../../contracts/perps/history-fill';
import { withDistributedLock } from '../../utils/distributedLock';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { snapshotUnfitReason } from './perps.history';
import { fillMarkets, type FillMarket, type HourSpan } from './perps.history-fill';
import { HistoryFillStatusStore } from './perps.history-fill.status';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/**
 * A read that was not made because its upstream has no room (the Hyperliquid weight gate): not a failure of the
 * upstream, so it does not count toward ending a pass early. The market is left for the next pass.
 */
export class FillDeferred extends Error {
  constructor(message = 'The upstream has no room, the read is deferred') {
    super(message);
    this.name = 'FillDeferred';
  }
}

/** What one fill is made of: who it covers, how it knows what is missing, and how it reads and stores one market. */
export interface FillJobConfig {
  kind: HistoryFillKind;
  depthDays: number;
  lockKey: string;
  /** Lanes run side by side; each reads its markets one at a time, `spacingMs` apart (a lane's own pace). */
  lanes: Record<string, { spacingMs: number }>;
  laneOf: (market: FillMarket) => string;
  /**
   * What the table is missing now: for each market of `markets` that lacks hours of the window, the span to read.
   * A market that is complete is not in the answer. Reads the table only.
   */
  plan: (markets: readonly FillMarket[], now: number) => Promise<Map<string, HourSpan>>;
  /** Reads one market's span from the upstream and stores what is missing. Throws when it could not (`FillDeferred` when it did not even ask). */
  read: (market: FillMarket, span: HourSpan) => Promise<void>;
}

/** What a job leans on. Every one has a default; the tests give fakes. */
export interface FillJobDeps {
  snapshots: { get(): Promise<PerpsSnapshot | null> };
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  status: Pick<HistoryFillStatusStore, 'write' | 'read'>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Milliseconds before the first look, between two looks, and between two passes of one run. */
  firstDelayMs: number;
  tickMs: number;
  roundPauseMs: number;
}

export const defaultFillJobDeps = (): FillJobDeps => ({
  snapshots: PerpsSnapshotService.getInstance(),
  lock: withDistributedLock,
  status: new HistoryFillStatusStore(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  firstDelayMs: HISTORY_FILL_FIRST_DELAY_MS,
  tickMs: HISTORY_FILL_TICK_MS,
  roundPauseMs: HISTORY_FILL_ROUND_PAUSE_MS,
});

interface Entry {
  market: FillMarket;
  span: HourSpan;
}

/**
 * One start-up fill of the hourly table: a background job, never started by a request.
 *
 * - It starts a minute and a half after the process, then looks every minute until it has run: it needs a whole
 *   market list (the same snapshot the sampler writes from) and the lock, so one instance fills at a time.
 * - It asks the table what is missing (`plan`), so a restart continues where the last run stopped; markets are read
 *   largest open interest first, in lanes that each have their own pace. A read that fails leaves the table
 *   untouched and the market for the next pass (at most `HISTORY_FILL_ROUNDS`, 10 minutes apart); five failures
 *   in a row end a lane's pass.
 * - Its progress is a copy in Redis (`HistoryFillStatusStore`) that the handlers of the pages read: `running` while it
 *   works, `done` when every market is complete, `failed` when markets are left after the last pass. It writes
 *   nothing but the table's missing hours (the config's `read`), and never calls an upstream from a request.
 * - When it has run (done or failed) this process does not run it again; a restart does.
 */
export class HistoryFillJob {
  private firstLook: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private finished = false;
  private stopped = false;

  private total = 0;
  private completed = 0;
  private failed = 0;
  private state: 'running' | 'done' | 'failed' = 'running';
  private startedAt: number | null = null;
  /** When the figures of the status last changed (not when it was last stored). */
  private changedAt: number | null = null;
  private lastWriteAt = 0;

  constructor(
    private readonly config: FillJobConfig,
    private readonly deps: FillJobDeps = defaultFillJobDeps()
  ) {}

  public start(): void {
    if (this.timer || this.firstLook) return;
    this.stopped = false;
    this.firstLook = setTimeout(() => {
      this.firstLook = null;
      void this.tick();
      this.timer = setInterval(() => void this.tick(), this.deps.tickMs);
      this.timer.unref?.();
    }, this.deps.firstDelayMs);
    this.firstLook.unref?.();
  }

  public stop(): void {
    this.stopped = true;
    if (this.firstLook) clearTimeout(this.firstLook);
    if (this.timer) clearInterval(this.timer);
    this.firstLook = null;
    this.timer = null;
  }

  /** One look: runs the fill when the market list and the lock allow it. Public for the tests; never throws. */
  public async tick(): Promise<void> {
    if (this.running || this.finished || this.stopped) return;
    this.running = true;
    try {
      const snapshot = await this.deps.snapshots.get();
      if (snapshotUnfitReason(snapshot) !== null || snapshot === null) return;
      const markets = fillMarkets(snapshot.perps);
      if (markets.length === 0) return;
      const ran = await this.deps.lock(this.config.lockKey, HISTORY_FILL_LOCK_TTL_S, () => this.run(markets), { renew: true });
      // Another instance holds the lock: once it reports `done` there is nothing left for this one to look at.
      if (!ran && (await this.deps.status.read(this.config.kind))?.state === 'done') this.end();
    } catch (error) {
      logDeduplicator.error('Perps history fill: a look failed', { fill: this.config.kind, error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.running = false;
    }
  }

  private end(): void {
    this.finished = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async run(markets: readonly FillMarket[]): Promise<void> {
    const { kind } = this.config;
    this.startedAt = this.changedAt = this.deps.now();
    this.state = 'running';
    this.total = markets.length;
    this.failed = 0;
    // The status is renewed every minute while the run lasts, so a process that dies leaves nothing that claims to be running.
    const heartbeat = setInterval(() => void this.write(true), HISTORY_FILL_HEARTBEAT_MS);
    heartbeat.unref?.();
    try {
      let pending: Entry[] | null = null;
      for (let round = 1; round <= HISTORY_FILL_ROUNDS && !this.stopped; round++) {
        if (pending === null) {
          const plan = await this.config.plan(markets, this.deps.now());
          pending = markets.filter((market) => plan.has(market.id)).map((market) => ({ market, span: plan.get(market.id) as HourSpan }));
          this.completed = markets.length - pending.length;
          logDeduplicator.info('Perps history fill: started', { fill: kind, markets: markets.length, missing: pending.length, depthDays: this.config.depthDays });
        }
        if (pending.length === 0) return await this.finish('done');
        await this.write(true);

        pending = await this.pass(pending);
        this.failed = pending.length;
        if (pending.length === 0) return await this.finish('done');
        if (this.stopped) return;
        if (round === HISTORY_FILL_ROUNDS) return await this.finish('failed');
        logDeduplicator.warn('Perps history fill: markets left, another pass follows', { fill: kind, left: pending.length, pauseMs: this.deps.roundPauseMs });
        this.changedAt = this.deps.now();
        await this.write(true);
        await this.deps.sleep(this.deps.roundPauseMs);
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** One pass over `entries`, the lanes side by side. The entries that could not be read are returned, in their order of reading. */
  private async pass(entries: Entry[]): Promise<Entry[]> {
    const byLane = new Map<string, Entry[]>(Object.keys(this.config.lanes).map((name) => [name, []]));
    for (const entry of entries) byLane.get(this.config.laneOf(entry.market))?.push(entry);
    const lefts = await Promise.all([...byLane].map(([name, lane]) => this.runLane(name, lane)));
    const left = new Set(lefts.flat());
    return entries.filter((entry) => left.has(entry));
  }

  private async runLane(name: string, entries: Entry[]): Promise<Entry[]> {
    const { spacingMs } = this.config.lanes[name];
    const left: Entry[] = [];
    let consecutive = 0;
    let lastAt = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < entries.length; i++) {
      if (this.stopped || consecutive >= HISTORY_FILL_MAX_CONSECUTIVE_FAILURES) {
        left.push(...entries.slice(i));
        break;
      }
      const wait = lastAt + spacingMs - this.deps.now();
      if (wait > 0) await this.deps.sleep(wait);
      lastAt = this.deps.now();
      try {
        await this.config.read(entries[i].market, entries[i].span);
        consecutive = 0;
        this.completed++;
        this.failed = Math.max(0, this.failed - 1);
        this.changedAt = this.deps.now();
        await this.write(false);
      } catch (error) {
        left.push(entries[i]);
        if (!(error instanceof FillDeferred)) {
          consecutive++;
          logDeduplicator.warn('Perps history fill: a market could not be read, it stays for the next pass', {
            fill: this.config.kind,
            lane: name,
            market: entries[i].market.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return left;
  }

  private async finish(state: 'done' | 'failed'): Promise<void> {
    this.state = state;
    this.changedAt = this.deps.now();
    await this.write(true);
    this.finished = true;
    this.end();
    const fields = { fill: this.config.kind, markets: this.total, done: this.completed, left: this.failed, ms: this.deps.now() - (this.startedAt ?? this.deps.now()) };
    if (state === 'done') logDeduplicator.info('Perps history fill: done', fields);
    else logDeduplicator.warn('Perps history fill: ended with markets left, a restart continues', fields);
  }

  /**
   * Stores the status: at once when `force`, else at most every few seconds. A heartbeat stores the same figures again
   * (the stored text does not change, only its time to live is renewed). Never throws.
   */
  private async write(force: boolean): Promise<void> {
    const now = this.deps.now();
    if (!force && now - this.lastWriteAt < HISTORY_FILL_WRITE_EVERY_MS) return;
    this.lastWriteAt = now;
    const status: HistoryFill = {
      kind: this.config.kind,
      state: this.state,
      marketsDone: this.completed,
      marketsTotal: this.total,
      marketsFailed: this.state === 'done' ? 0 : this.failed,
      depthDays: this.config.depthDays,
      startedAt: this.startedAt,
      updatedAt: this.changedAt,
    };
    try {
      await this.deps.status.write(status, this.state === 'running' ? HISTORY_FILL_RUNNING_TTL_S : HISTORY_FILL_ENDED_TTL_S);
    } catch (error) {
      logDeduplicator.warn('Perps history fill: the status could not be stored', { fill: this.config.kind, error: error instanceof Error ? error.message : String(error) });
    }
  }
}
