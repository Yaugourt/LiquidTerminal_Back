import {
  HIP4_ANALYTICS_1D_LIMIT,
  HIP4_ANALYTICS_1D_MAX_PAGES,
  HIP4_ANALYTICS_1D_VIEW_KEY,
  HIP4_ANALYTICS_1H_LIMIT,
  HIP4_ANALYTICS_1H_VIEW_KEY,
  HIP4_ANALYTICS_EVERY_S,
  HIP4_DAY_MS,
  HIP4_HOUR_MS,
} from '../../constants/hip4';
import { HypeDexerHip4Client } from '../../clients/hypedexer/rest/hip4/hip4.client';
import { hip4SeriesSchema, type Hip4Series } from '../../contracts/hip4/analytics';
import { viewScheduler, type ViewDef } from '../../core/viewScheduler';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { parseHip4AnalyticsPage, readHip4Series } from './hip4.analytics';
import { hip4AnalyticsEnabled } from './hip4.switches';

/** One series as a route reads it: whether it is read at all, and its last copy. */
export interface Hip4SeriesRead {
  on: boolean;
  series: Hip4Series | null;
}

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface Hip4AnalyticsDeps {
  /** `/hip4/analytics` of the provider as it wraps it (the rows and the cursor), newest first. */
  fetchPage(params: { interval: '1d' | '1h'; limit: number; cursor?: string }): Promise<unknown>;
  scheduler: Pick<typeof viewScheduler, 'register' | 'peek'>;
  now(): number;
}

const defaultDeps = (): Hip4AnalyticsDeps => ({
  fetchPage: (params) => HypeDexerHip4Client.getInstance().getAnalyticsPage(params),
  scheduler: viewScheduler,
  now: Date.now,
});

/**
 * The provider's two series of the section (all coins together): the days since the beginning and the hours of the last
 * 30 days, each a view of the scheduler kept warm and read once an hour (BK-P-81, BK-P-82). A read that fails, or
 * gives no usable bucket, keeps the last copy and is tried again after 15 s, then further apart, up to ten minutes. A
 * request only reads the last copy: it starts no upstream call.
 */
export class Hip4AnalyticsService {
  private static instance: Hip4AnalyticsService;

  /** Each stored value checked once per copy. */
  private readonly parsed = new Map<string, { computedAt: string; series: Hip4Series | null }>();

  constructor(private readonly deps: Hip4AnalyticsDeps = defaultDeps()) {}

  public static getInstance(): Hip4AnalyticsService {
    if (!Hip4AnalyticsService.instance) Hip4AnalyticsService.instance = new Hip4AnalyticsService();
    return Hip4AnalyticsService.instance;
  }

  public views(): Record<'daily' | 'hourly', ViewDef<Hip4Series>> {
    const cadence = { activeS: HIP4_ANALYTICS_EVERY_S, idleS: HIP4_ANALYTICS_EVERY_S };
    return {
      daily: { key: HIP4_ANALYTICS_1D_VIEW_KEY, cadence, compute: () => this.computeDaily() },
      hourly: { key: HIP4_ANALYTICS_1H_VIEW_KEY, cadence, compute: () => this.computeHourly() },
    };
  }

  /** Makes the scheduler keep both series warm. A no-op when `HIP4_ENABLED=false` or `HIP4_ANALYTICS_ENABLED=false`. */
  public registerDefaults(): void {
    if (!hip4AnalyticsEnabled()) {
      logDeduplicator.info('HIP-4 analytics read disabled (HIP4_ENABLED or HIP4_ANALYTICS_ENABLED is false)');
      return;
    }
    const { daily, hourly } = this.views();
    this.deps.scheduler.register(daily);
    this.deps.scheduler.register(hourly);
  }

  public daily(): Promise<Hip4SeriesRead> {
    return this.read(this.views().daily);
  }

  public hourly(): Promise<Hip4SeriesRead> {
    return this.read(this.views().hourly);
  }

  /** The whole daily series: the provider's cursor is followed only past a full page, so a read is one call today. */
  public async computeDaily(): Promise<Hip4Series> {
    const readAtMs = this.deps.now();
    const rows: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < HIP4_ANALYTICS_1D_MAX_PAGES; page += 1) {
      const answer = parseHip4AnalyticsPage(await this.deps.fetchPage({ interval: '1d', limit: HIP4_ANALYTICS_1D_LIMIT, ...(cursor ? { cursor } : {}) }));
      rows.push(...answer.rows);
      if (answer.rows.length < HIP4_ANALYTICS_1D_LIMIT || answer.nextCursor === null || answer.nextCursor === cursor) break;
      cursor = answer.nextCursor;
    }
    return this.seriesOf(rows, HIP4_DAY_MS, readAtMs);
  }

  public async computeHourly(): Promise<Hip4Series> {
    const readAtMs = this.deps.now();
    const answer = parseHip4AnalyticsPage(await this.deps.fetchPage({ interval: '1h', limit: HIP4_ANALYTICS_1H_LIMIT }));
    return this.seriesOf(answer.rows, HIP4_HOUR_MS, readAtMs);
  }

  /** Throws on a read with no usable bucket, so that the scheduler keeps the last copy. */
  private seriesOf(rows: unknown[], bucketMs: number, readAtMs: number): Hip4Series {
    const series = readHip4Series(rows, bucketMs, readAtMs);
    if (series.dropped > 0) logDeduplicator.warn('HIP-4 analytics: some rows were malformed or contradicted each other and are left out', { bucketMs, dropped: series.dropped });
    if (series.buckets.length === 0) throw new Error('the analytics series holds no usable bucket');
    return series;
  }

  private async read(view: ViewDef<Hip4Series>): Promise<Hip4SeriesRead> {
    // Switched off, the view is not even looked at: looking at it would make the scheduler compute it.
    if (!hip4AnalyticsEnabled()) return { on: false, series: null };
    const result = await this.deps.scheduler.peek(view);
    if (!result) return { on: true, series: null };
    const held = this.parsed.get(view.key);
    if (held?.computedAt === result.computedAt) return { on: true, series: held.series };
    const checked = hip4SeriesSchema.safeParse(result.data);
    if (!checked.success) logDeduplicator.warn('HIP-4 analytics: a stored series does not match its shape, it is left out', { view: view.key });
    const series = checked.success ? checked.data : null;
    this.parsed.set(view.key, { computedAt: result.computedAt, series });
    return { on: true, series };
  }
}
