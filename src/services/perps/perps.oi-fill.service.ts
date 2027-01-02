import { HypeDexerInfoClient } from '../../clients/hypedexer/rest/info/info.client';
import {
  OI_FILL_EXTRA_PAGES,
  OI_FILL_LOCK,
  OI_FILL_PAGE_ROWS,
  OI_FILL_SAMPLES_PER_HOUR,
  OI_FILL_SOURCE,
  OI_FILL_SPACING_MS,
  historyFillDays,
  historyFillEnabled,
} from '../../constants/perps.history-fill';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { HOUR_MS } from './perps.history';
import { fillWindowStart, missingSpan, type FillMarket, type HourSpan } from './perps.history-fill';
import { HistoryFillJob, type FillJobConfig, type FillJobDeps } from './perps.history-fill.runner';
import { lastClosedHour } from './perps.market-hourly';
import { oiHourRows, parseOiSamples, type OiSample } from './perps.oi-fill';

const LANE = 'provider';

/** What the fill leans on. Every one has a default; the tests give fakes. */
export interface OiFillDeps {
  repository: Pick<PerpMarketHourlyRepository, 'readPresentHours' | 'fillOiHours'>;
  provider: { openInterestHistory(coin: string, startTime: number, endTime: number, limit: number): Promise<unknown> };
  depthDays: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps = (): OiFillDeps => ({
  repository: new PerpMarketHourlyRepository(),
  provider: HypeDexerInfoClient.getInstance(),
  depthDays: historyFillDays('oi'),
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/**
 * The open interest fill: 8 days (the setting) of hourly open interest of every market, once, when the server starts, from
 * the data provider's `openInterestHistory` (Hyperliquid has no such history).
 *
 * - One market's span is read newest page first, 10,000 samples a call (3 credits a call whatever the rows, measured
 *   2026-12-08): 8 days of a market are about 22,500 samples, so 3 calls, 9 credits. Calls are 1.1 s apart.
 * - Only hours with no open interest in the table are read and written (`fillOiHours`): the sampler's rows win. The rule
 *   that turns samples into an hour is in `perps.oi-fill.ts`.
 * - Rows are created with `source` `hd-backfill`. A HIP-3 market's history starts when it was listed (its pages are short).
 * - Off with `PERPS_OI_FILL_ENABLED=false`; `PERPS_OI_FILL_DAYS` is the depth (1 to 30; 30 days is about 9,800 credits).
 */
export function oiFillConfig(deps: OiFillDeps): FillJobConfig {
  let lastCallAt = Number.NEGATIVE_INFINITY;
  const paced = async <T>(call: () => Promise<T>): Promise<T> => {
    const rest = lastCallAt + OI_FILL_SPACING_MS - deps.now();
    if (rest > 0) await deps.sleep(rest);
    lastCallAt = deps.now();
    return call();
  };

  /** The samples of the span, newest page first: each page ends 1 ms before the oldest sample of the one before. */
  const readSamples = async (market: FillMarket, span: HourSpan): Promise<OiSample[]> => {
    const startTime = span.firstHour;
    const hours = (span.lastHour - span.firstHour) / HOUR_MS + 1;
    const maxPages = Math.ceil((hours * OI_FILL_SAMPLES_PER_HOUR) / OI_FILL_PAGE_ROWS) + OI_FILL_EXTRA_PAGES;
    const samples: OiSample[] = [];
    let endTime = span.lastHour + HOUR_MS - 1;
    for (let page = 1; page <= maxPages; page++) {
      const answer = await paced(() => deps.provider.openInterestHistory(market.id, startTime, endTime, OI_FILL_PAGE_ROWS));
      const { samples: rows, invalid } = parseOiSamples(answer, market.id);
      if (invalid > 0) logDeduplicator.warn('Perps OI fill: rows of the provider were not samples', { market: market.id, invalid });
      samples.push(...rows);
      const history = (answer as { history: unknown[] }).history;
      if (history.length < OI_FILL_PAGE_ROWS || rows.length === 0) return samples;
      endTime = rows.reduce((oldest, row) => Math.min(oldest, row.time), Number.POSITIVE_INFINITY) - 1;
      if (endTime < startTime) return samples;
    }
    logDeduplicator.warn('Perps OI fill: the page bound was reached, the oldest hours of the span may be missing', { market: market.id, maxPages });
    return samples;
  };

  return {
    kind: 'oi',
    depthDays: deps.depthDays,
    lockKey: OI_FILL_LOCK,
    lanes: { [LANE]: { spacingMs: 0 } },
    laneOf: () => LANE,
    plan: async (markets, now) => {
      const lastHour = lastClosedHour(now);
      const firstHour = fillWindowStart(lastHour, deps.depthDays);
      const present = await deps.repository.readPresentHours('oi_usd', firstHour, lastHour);
      const plan = new Map<string, HourSpan>();
      for (const market of markets) {
        const span = missingSpan(present.get(market.id), firstHour, lastHour);
        if (span) plan.set(market.id, span);
      }
      return plan;
    },
    read: async (market, span) => {
      const { rows } = oiHourRows(market, await readSamples(market, span), span, OI_FILL_SOURCE);
      if (rows.length > 0) await deps.repository.fillOiHours(rows);
    },
  };
}

/** The open interest fill as a service of the client initializer (`startPolling` / `stopPolling`). With its switch off nothing is built and nothing is called. */
export class PerpsOiFillService {
  private static instance: PerpsOiFillService;

  private job: HistoryFillJob | null = null;

  constructor(
    private readonly fillDeps?: OiFillDeps,
    private readonly jobDeps?: FillJobDeps
  ) {}

  public static getInstance(): PerpsOiFillService {
    if (!PerpsOiFillService.instance) PerpsOiFillService.instance = new PerpsOiFillService();
    return PerpsOiFillService.instance;
  }

  public static enabled(): boolean {
    return historyFillEnabled('oi');
  }

  public startPolling(): void {
    if (!PerpsOiFillService.enabled()) {
      logDeduplicator.info('Perps open interest history fill disabled (PERPS_OI_FILL_ENABLED=false)');
      return;
    }
    const deps = this.fillDeps ?? defaultDeps();
    this.job ??= new HistoryFillJob(oiFillConfig(deps), this.jobDeps);
    this.job.start();
    logDeduplicator.info('Perps open interest history fill scheduled', { depthDays: deps.depthDays });
  }

  public stopPolling(): void {
    this.job?.stop();
  }
}
