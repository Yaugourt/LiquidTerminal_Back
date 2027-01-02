import { HIP3_TRADERS_FAILURE_PAUSE_MS, HIP3_TRADERS_ROWS, hip3TradersViewKey } from '../../constants/hip3';
import { hip3TradersViewSchema, type Hip3TradersView } from '../../contracts/hip3/traders';
import { viewScheduler, type ViewDef } from '../../core/viewScheduler';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { IndexerHip3Service } from '../indexer/indexer-hip3.service';
import { tradersPeriodS, tradersViewOf, type TradersCopy, type TradersDexStatus } from './hip3.traders';

/** What the views lean on. Every one has a default; the tests give fakes. */
export interface Hip3TradersViewsDeps {
  /** The data indexer's cached HIP-3 service, the one the `/indexer/hip3/*` routes use. */
  source: Pick<IndexerHip3Service, 'getLeaderboard'>;
  scheduler: Pick<typeof viewScheduler, 'peek'>;
  now: () => number;
}

const defaultDeps = (): Hip3TradersViewsDeps => ({ source: IndexerHip3Service.getInstance(), scheduler: viewScheduler, now: () => Date.now() });

/**
 * The views of the top traders (`hip3:traders:v1:{dex}`), one per DEX of the registry: the ten best of the data
 * indexer's per-DEX ranking (3 credits a read, measured 2026-12-08). A view is computed by the scheduler while someone
 * watches it (every hour, every 6 hours for a halted DEX), never by a request, and kept in Redis for 6 hours; with
 * nobody watching, nothing runs and nothing is billed. A request only reads the last value: `peek` marks the view as
 * watched and never computes it nor waits for it.
 *
 * The key space is bounded by the caller: only a code the registry resolved reaches `view`, so at most
 * `HIP3_DEX_MAX` keys exist whatever a request sends.
 *
 * A failed read is not tried again for `HIP3_TRADERS_FAILURE_PAUSE_MS` whatever the scheduler's own retry is (it starts
 * at 15 seconds): the shared client already makes up to three attempts a read, and whether the provider bills a call
 * that failed has not been observed, so a provider that is down must not be asked every few seconds for ten DEX.
 */
export class Hip3TradersViews {
  private static instance: Hip3TradersViews;

  /** When the last read of each DEX failed, epoch ms, by lower-cased code; cleared by the next success. */
  private readonly failedAt = new Map<string, number>();
  /** The last stored value of each view that was checked against its shape, so that a copy is parsed once, not per request. */
  private readonly parsed = new Map<string, { computedAt: string; view: Hip3TradersView | null }>();

  constructor(private readonly deps: Hip3TradersViewsDeps = defaultDeps()) {}

  public static getInstance(): Hip3TradersViews {
    if (!Hip3TradersViews.instance) Hip3TradersViews.instance = new Hip3TradersViews();
    return Hip3TradersViews.instance;
  }

  /** The scheduler's view of a DEX (its code in the registry's spelling). Computed only while asked: no idle period. */
  public view(dex: string, status: TradersDexStatus): ViewDef<Hip3TradersView> {
    return { key: hip3TradersViewKey(dex), cadence: { activeS: tradersPeriodS(status), idleS: 0 }, compute: () => this.compute(dex) };
  }

  /**
   * One read of the ranking. Throws when the provider cannot be read, answers something that is not a ranking, or the
   * last read failed less than `HIP3_TRADERS_FAILURE_PAUSE_MS` ago (nothing is asked then), so the scheduler keeps its
   * last value and retries later.
   */
  public async compute(dex: string): Promise<Hip3TradersView> {
    const key = dex.toLowerCase();
    const now = this.deps.now();
    const failed = this.failedAt.get(key);
    if (failed !== undefined && now - failed < HIP3_TRADERS_FAILURE_PAUSE_MS) throw new Error('HIP-3 traders: paused after a failed read');
    try {
      const view = tradersViewOf(dex, await this.deps.source.getLeaderboard({ dex_id: dex, limit: HIP3_TRADERS_ROWS }));
      this.failedAt.delete(key);
      return view;
    } catch (error) {
      this.failedAt.set(key, now);
      throw error;
    }
  }

  /**
   * The last value of a DEX's view with the time it was computed, or null when there is none yet (the scheduler
   * computes it within seconds of this first look). A stored value that does not match its shape is no value.
   */
  public async peek(dex: string, status: TradersDexStatus): Promise<TradersCopy | null> {
    const result = await this.deps.scheduler.peek(this.view(dex, status));
    if (!result) return null;
    const key = dex.toLowerCase();
    let held = this.parsed.get(key);
    if (held?.computedAt !== result.computedAt) {
      const checked = hip3TradersViewSchema.safeParse(result.data);
      if (!checked.success) logDeduplicator.warn('HIP-3 traders: a stored view does not match its shape, it is left out', { dex: key });
      held = { computedAt: result.computedAt, view: checked.success ? checked.data : null };
      this.parsed.set(key, held);
    }
    return held.view ? { view: held.view, computedAt: Date.parse(result.computedAt) } : null;
  }
}
