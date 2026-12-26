import { HIP3_HISTORY_ACTIVE_S, HIP3_HISTORY_RANGES, HIP3_HISTORY_TIMEOUT_MS, hip3HistoryViewKey } from '../../constants/hip3';
import { hip3HistoryViewSchema, type Hip3HistoryRange, type Hip3HistoryView } from '../../contracts/hip3/history';
import { viewScheduler, type ViewDef } from '../../core/viewScheduler';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { buildHistoryView, historyWindow, type HistoryCopy } from './hip3.history';

/** What the views lean on. Every one has a default; the tests give fakes. */
export interface Hip3HistoryViewsDeps {
  repository: Pick<PerpMarketHourlyRepository, 'readDexDays' | 'readFirstHip3Hour'>;
  scheduler: Pick<typeof viewScheduler, 'peek'>;
  now: () => number;
}

const defaultDeps = (): Hip3HistoryViewsDeps => ({ repository: new PerpMarketHourlyRepository(), scheduler: viewScheduler, now: () => Date.now() });

/** The ranges, for the code that goes through all of them. */
export const HIP3_HISTORY_RANGE_KEYS = Object.keys(HIP3_HISTORY_RANGES) as Hip3HistoryRange[];

/**
 * The four views of the history (`hip3:history:v1:{7d,30d,90d,all}`): per DEX and UTC day, the open interest and
 * volume read from our own hourly table (`PerpMarketHourlyRepository.readDexDays`). A view is computed by the
 * scheduler while someone watches it (every 5 minutes), never by a request, and kept in Redis for 6 hours; with
 * nobody watching, nothing runs. A request only reads the last value: `peek` marks the view as watched and never
 * computes it nor waits for it, so a view with no value yet answers "none" and the block says so.
 *
 * The key space is these four keys: the range is an enumeration, and the DEX of a request is a slice of a view,
 * never a key of its own.
 */
export class Hip3HistoryViews {
  private static instance: Hip3HistoryViews;

  /** The last stored value of each view that was checked against its shape, so that a copy is parsed once, not per request. */
  private readonly parsed = new Map<Hip3HistoryRange, { computedAt: string; view: Hip3HistoryView | null }>();

  constructor(private readonly deps: Hip3HistoryViewsDeps = defaultDeps()) {}

  public static getInstance(): Hip3HistoryViews {
    if (!Hip3HistoryViews.instance) Hip3HistoryViews.instance = new Hip3HistoryViews();
    return Hip3HistoryViews.instance;
  }

  /** The scheduler's view of a range. Computed only while asked: no idle period. */
  public view(range: Hip3HistoryRange): ViewDef<Hip3HistoryView> {
    return { key: hip3HistoryViewKey(range), cadence: { activeS: HIP3_HISTORY_ACTIVE_S, idleS: 0 }, compute: () => this.compute(range) };
  }

  /**
   * One pass over the table: where the record starts, then the rows that stand for the days of the range. Throws
   * when the table cannot be read, so the scheduler keeps its last value and retries later.
   */
  public async compute(range: Hip3HistoryRange): Promise<Hip3HistoryView> {
    const now = this.deps.now();
    const limits = { timeoutMs: HIP3_HISTORY_TIMEOUT_MS };
    const firstHourMs = await this.deps.repository.readFirstHip3Hour(limits);
    const { fromDay, toDay } = historyWindow(range, now, firstHourMs);
    return buildHistoryView(range, now, firstHourMs, await this.deps.repository.readDexDays(fromDay, toDay, limits));
  }

  /**
   * The last value of a range's view with the time it was computed, or null when there is none yet (the scheduler
   * computes it within seconds of this first look). A stored value that does not match its shape is no value.
   */
  public async peek(range: Hip3HistoryRange): Promise<HistoryCopy | null> {
    const result = await this.deps.scheduler.peek(this.view(range));
    if (!result) return null;
    let held = this.parsed.get(range);
    if (held?.computedAt !== result.computedAt) {
      const checked = hip3HistoryViewSchema.safeParse(result.data);
      if (!checked.success) logDeduplicator.warn('HIP-3 history: a stored view does not match its shape, it is left out', { range });
      held = { computedAt: result.computedAt, view: checked.success ? checked.data : null };
      this.parsed.set(range, held);
    }
    return held.view ? { view: held.view, computedAt: Date.parse(result.computedAt) } : null;
  }
}
