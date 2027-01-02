import { HIP4_ACTIVITY_MEMO_MS } from '../../constants/hip4';
import type { SerializedAnswer } from '../perps/perps.markets';
import { serializeFigures } from '../../utils/serializeFigures';
import { buildHip4Activity, hasHip4ActivityData } from './hip4.activity';
import { Hip4AnalyticsService, type Hip4SeriesRead } from './hip4.analytics.service';
import { Hip4DigestService, type Hip4DigestRead } from './hip4.digest.service';
import { Hip4FillsFeedService } from './hip4.fills-feed.service';

/** What the service leans on. Every one has a default; the tests give fakes. Every one is a copy, none calls an upstream. */
export interface Hip4ActivityDeps {
  digest: () => Promise<Hip4DigestRead>;
  daily: () => Promise<Hip4SeriesRead>;
  feed: Pick<Hip4FillsFeedService, 'isOn' | 'downSinceMs' | 'sizesAt' | 'lastTrade'>;
  now: () => number;
}

const defaultDeps = (): Hip4ActivityDeps => ({
  digest: () => Hip4DigestService.getInstance().get(),
  daily: () => Hip4AnalyticsService.getInstance().daily(),
  feed: Hip4FillsFeedService.getInstance(),
  now: Date.now,
});

/**
 * The answer of `GET /hip4/activity`, built from the digest, the copy of the daily series and the RAM of the live fills:
 * no upstream call, no query. Serialized once per version of the copies and per 10 seconds.
 */
export class Hip4ActivityService {
  private static instance: Hip4ActivityService;

  private held: { key: string; answer: SerializedAnswer } | null = null;

  constructor(private readonly deps: Hip4ActivityDeps = defaultDeps()) {}

  public static getInstance(): Hip4ActivityService {
    if (!Hip4ActivityService.instance) Hip4ActivityService.instance = new Hip4ActivityService();
    return Hip4ActivityService.instance;
  }

  /** The serialized answer; null when no block has data (a 503). */
  public async get(): Promise<SerializedAnswer | null> {
    const [read, daily] = await Promise.all([this.deps.digest(), this.deps.daily()]);
    const now = this.deps.now();
    const key = `${read.key}|${daily.series?.readAtMs ?? 'none'}|${Math.floor(now / HIP4_ACTIVITY_MEMO_MS)}`;
    if (this.held?.key === key) return this.held.answer;

    const { feed } = this.deps;
    const on = feed.isOn();
    const activity = buildHip4Activity({
      copy: read.copy,
      digest: read.digest,
      contextsAt: read.contextsAt,
      daily,
      sizes: { on, downSince: feed.downSinceMs(), read: on ? feed.sizesAt(now) : null },
      trades: feed,
      now,
    });
    if (!hasHip4ActivityData(activity)) return null;
    const answer = serializeFigures('hip4-activity', activity);
    this.held = { key, answer };
    return answer;
  }
}
