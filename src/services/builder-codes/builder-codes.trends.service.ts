import {
  BUILDER_CODES_OVERVIEW_MEMO_MS,
  BUILDER_CODES_RATES_DAYS,
  BUILDER_CODES_TRENDS_LOOKBACK_DAYS,
  BUILDER_CODES_TRENDS_MEMO_MS,
  BUILDER_CODES_TRENDS_RANGE_DAYS,
  BUILDER_CODES_TRENDS_STATEMENT_TIMEOUT_MS,
  BUILDER_CODES_TRENDS_TOP_BUILDERS,
  BUILDER_CODES_TRENDS_WEEKS,
} from '../../constants/builder-codes';
import type { BuilderCodesTrendsQuery } from '../../contracts/builder-codes/trends';
import { BuilderDailyRepository, type BuilderHistoryRead } from '../../repositories/prisma/builder-daily.repository';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import { addDays, isoDay } from '../builders/builder-growth.util';
import type { SerializedAnswer } from '../perps/perps.markets';
import { indexerInputs, type BuilderCodesInputs } from './builder-codes.inputs';
import { withheldNames } from './builder-codes.rows';
import { builderCodesEnabled } from './builder-codes.switches';
import { buildBuilderCodesTrends, hasTrendsData, mondayOf } from './builder-codes.trends';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface BuilderCodesTrendsDeps {
  inputs: Pick<BuilderCodesInputs, 'statsAll'>;
  /** The read of the daily table for one range; throws when the table cannot be read. */
  history: (query: BuilderCodesTrendsQuery, closedDay: string) => Promise<BuilderHistoryRead>;
  enabled: () => boolean;
  withheld: () => ReadonlySet<string>;
  now: () => number;
}

const defaultDeps = (): BuilderCodesTrendsDeps => {
  const repository = new BuilderDailyRepository();
  return {
    inputs: indexerInputs(),
    history: (query, closedDay) =>
      repository.readHistory({
        rangeDays: query.range === 'all' ? null : BUILDER_CODES_TRENDS_RANGE_DAYS[query.range],
        closedDay,
        weeksFrom: addDays(mondayOf(closedDay), -7 * BUILDER_CODES_TRENDS_WEEKS),
        lookbackDays: BUILDER_CODES_TRENDS_LOOKBACK_DAYS,
        largest: BUILDER_CODES_TRENDS_TOP_BUILDERS,
        rateDays: BUILDER_CODES_RATES_DAYS,
        timeoutMs: BUILDER_CODES_TRENDS_STATEMENT_TIMEOUT_MS,
      }),
    enabled: builderCodesEnabled,
    withheld: () => withheldNames(),
    now: Date.now,
  };
};

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /builder-codes/trends`. The daily table is read with a few grouped statements in one bounded
 * transaction, at most once a minute per range in this process (a failed read serves the last one, dated by its own
 * time, and says it is stale after three minutes); the totals are the data indexer's input shared with the Overview.
 * The answer is serialized once per set of read times and per 10 seconds, so a poll inside the minute gets a 304.
 */
export class BuilderCodesTrendsService {
  private static instance: BuilderCodesTrendsService;

  private readonly histories = new Map<string, BuilderHistoryRead>();
  private readonly inflight = new Map<string, Promise<BuilderHistoryRead | null>>();
  private readonly held = new Map<string, Held>();

  constructor(private readonly deps: BuilderCodesTrendsDeps = defaultDeps()) {}

  public static getInstance(): BuilderCodesTrendsService {
    if (!BuilderCodesTrendsService.instance) BuilderCodesTrendsService.instance = new BuilderCodesTrendsService();
    return BuilderCodesTrendsService.instance;
  }

  private async historyOf(query: BuilderCodesTrendsQuery, closedDay: string): Promise<BuilderHistoryRead | null> {
    const last = this.histories.get(query.range);
    if (last && this.deps.now() - last.readAt < BUILDER_CODES_TRENDS_MEMO_MS) return last;
    const running = this.inflight.get(query.range);
    if (running) return running;
    const read = (async () => {
      try {
        const fresh = await this.deps.history(query, closedDay);
        const stamped = { ...fresh, readAt: this.deps.now() };
        this.histories.set(query.range, stamped);
        return stamped;
      } catch (error) {
        logDeduplicator.warn('Builder codes trends: the daily table could not be read', { range: query.range, error: error instanceof Error ? error.message : String(error) });
        return last ?? null;
      } finally {
        this.inflight.delete(query.range);
      }
    })();
    this.inflight.set(query.range, read);
    return read;
  }

  /** The serialized answer; null when the section is off or no block has data (a 503). */
  public async get(query: BuilderCodesTrendsQuery): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const now = this.deps.now();
    const closedDay = addDays(isoDay(new Date(now)), -1);
    const [history, stats] = await Promise.all([this.historyOf(query, closedDay), this.deps.inputs.statsAll()]);
    const withheld = this.deps.withheld();
    const key = `${history?.readAt ?? 'none'},${stats?.readAt ?? 'none'}|${closedDay}|${[...withheld].sort().join(',')}|${Math.floor(now / BUILDER_CODES_OVERVIEW_MEMO_MS)}`;
    const held = this.held.get(query.range);
    if (held?.key === key) return held.answer;
    const answer = buildBuilderCodesTrends({ range: query.range, history, stats, withheld, now });
    if (!hasTrendsData(answer)) return null;
    const serialized = serializeFigures(`builder-codes-trends-${query.range}`, answer);
    this.held.set(query.range, { key, answer: serialized });
    return serialized;
  }
}
