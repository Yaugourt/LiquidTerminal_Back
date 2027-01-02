import { HIP4_ACTIVITY_MEMO_MS } from '../../constants/hip4';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeFigures } from '../../utils/serializeFigures';
import { buildHip4ActivityHistory, hasHip4ActivityHistoryData } from './hip4.activity-history';
import { Hip4AnalyticsService, type Hip4SeriesRead } from './hip4.analytics.service';

/** What the service leans on. Both are copies, neither calls an upstream; the tests give fakes. */
export interface Hip4ActivityHistoryDeps {
  daily: () => Promise<Hip4SeriesRead>;
  hourly: () => Promise<Hip4SeriesRead>;
  now: () => number;
}

const defaultDeps = (): Hip4ActivityHistoryDeps => ({
  daily: () => Hip4AnalyticsService.getInstance().daily(),
  hourly: () => Hip4AnalyticsService.getInstance().hourly(),
  now: Date.now,
});

/**
 * The answer of `GET /hip4/activity/history`, built from the copies of the two series: no upstream call, no query.
 * Serialized once per version of the copies and per 10 seconds (their age follows the clock).
 */
export class Hip4ActivityHistoryService {
  private static instance: Hip4ActivityHistoryService;

  private held: { key: string; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: Hip4ActivityHistoryDeps = defaultDeps()) {}

  public static getInstance(): Hip4ActivityHistoryService {
    if (!Hip4ActivityHistoryService.instance) Hip4ActivityHistoryService.instance = new Hip4ActivityHistoryService();
    return Hip4ActivityHistoryService.instance;
  }

  /** The serialized answer; null when neither block has data (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    const [daily, hourly] = await Promise.all([this.deps.daily(), this.deps.hourly()]);
    const now = this.deps.now();
    const key = `${daily.on}|${daily.series?.readAtMs ?? 'none'}|${hourly.series?.readAtMs ?? 'none'}|${Math.floor(now / HIP4_ACTIVITY_MEMO_MS)}`;
    if (this.held?.key === key) return this.held.answer;
    const history = buildHip4ActivityHistory({ daily, hourly, now });
    if (!hasHip4ActivityHistoryData(history)) return null;
    const answer = serializeFigures('hip4-activity-history', history);
    this.held = { key, answer };
    return answer;
  }
}
