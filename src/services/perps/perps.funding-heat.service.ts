import {
  FUNDING_HEAT_ACTIVE_S,
  FUNDING_HEAT_IDLE_S,
  FUNDING_HEAT_STALE_AFTER_PERIODS,
  FUNDING_HEAT_TIMEOUT_MS,
  FUNDING_HEAT_VIEW_KEY,
  FUNDING_HEAT_DAYS,
} from '../../constants/perps.funding-history';
import type { HistoryFill } from '../../contracts/perps/history-fill';
import { fundingHeatViewSchema, type FundingHeatDays, type FundingHeatView } from '../../contracts/perps/funding-history';
import { viewScheduler, type ViewDef } from '../../core/viewScheduler';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { buildHeat, buildHeatView, heatMarkets, hoursOf } from './perps.funding-history';
import { HistoryFillReader, historyFillKey } from './perps.history-fill.reader';
import { PerpsFundingService } from './perps.funding.service';
import { lastClosedHour, windowStart } from './perps.market-hourly';
import type { SerializedAnswer } from './perps.markets';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface FundingHeatDeps {
  repository: Pick<PerpMarketHourlyRepository, 'readFundingGrid'>;
  scheduler: Pick<typeof viewScheduler, 'register' | 'peek'>;
  /** The market snapshot (a copy in RAM or Redis, never an upstream call): which markets are the largest. Null when there is none. */
  snapshot: () => Promise<PerpsSnapshot | null>;
  /** How far the start-up fill of the paid rates is (a copy the fill keeps, never an upstream call). */
  historyFill: () => Promise<HistoryFill>;
  now: () => number;
}

const defaultDeps = (): FundingHeatDeps => ({
  repository: new PerpMarketHourlyRepository(),
  scheduler: viewScheduler,
  snapshot: () => PerpsSnapshotService.getInstance().get(),
  historyFill: () => HistoryFillReader.getInstance().get('funding'),
  now: Date.now,
});

/** The longest window the grid is stored for; the shorter one is the end of it. */
const LONGEST_DAYS = Math.max(...FUNDING_HEAT_DAYS) as FundingHeatDays;

/**
 * `GET /perps/funding/heat`: the hourly funding of the largest markets by open interest, on one shared axis of
 * hours, over 7 or 14 days. One view of the scheduler (`perps:funding:heat:v1`) reads the longest window once an
 * hour (one statement over our own hourly table for the 60 markets) and keeps it in Redis; the 7 day answer is the
 * end of the 14 day one. A request reads the last value and starts neither a query nor an upstream call.
 */
export class PerpsFundingHeatService {
  private static instance: PerpsFundingHeatService;

  /** The serialized answers by window, kept until the copy they were made from changes. */
  private readonly held = new Map<FundingHeatDays, { key: string; answer: SerializedAnswer }>();
  private parsed: { computedAt: string; view: FundingHeatView | null } | null = null;

  constructor(private readonly deps: FundingHeatDeps = defaultDeps()) {}

  public static getInstance(): PerpsFundingHeatService {
    if (!PerpsFundingHeatService.instance) PerpsFundingHeatService.instance = new PerpsFundingHeatService();
    return PerpsFundingHeatService.instance;
  }

  /** The scheduler's view of the heat grid. */
  public view(): ViewDef<FundingHeatView> {
    return {
      key: FUNDING_HEAT_VIEW_KEY,
      cadence: { activeS: FUNDING_HEAT_ACTIVE_S, idleS: FUNDING_HEAT_IDLE_S },
      compute: () => this.compute(),
    };
  }

  /** Makes the scheduler know the view and keep it warm. A no-op when `PERPS_FUNDING_ENABLED=false`. */
  public registerDefaults(): void {
    if (!PerpsFundingService.enabled()) return;
    this.deps.scheduler.register(this.view());
  }

  /** One pass over the table. Throws when there is no market list or the table cannot be read, so the scheduler keeps the last value. */
  public async compute(): Promise<FundingHeatView> {
    const snapshot = await this.deps.snapshot();
    if (!snapshot) throw new Error('No market list to pick the largest markets from');
    const now = this.deps.now();
    const toHourMs = lastClosedHour(now);
    const hours = hoursOf(LONGEST_DAYS);
    const markets = heatMarkets(snapshot.perps);
    const rows = await this.deps.repository.readFundingGrid(
      markets.map((market) => market.id),
      windowStart(toHourMs, hours),
      toHourMs,
      { timeoutMs: FUNDING_HEAT_TIMEOUT_MS }
    );
    return buildHeatView(markets, rows, toHourMs, hours, now);
  }

  /** The serialized answer for a window, built once per copy of the grid. Null when the page is switched off: a 503. */
  public async get(days: FundingHeatDays): Promise<SerializedAnswer | null> {
    if (!PerpsFundingService.enabled()) return null;
    const result = await this.deps.scheduler.peek(this.view());
    const view = result ? this.parseView(result.computedAt, result.data) : null;
    const fill = await this.deps.historyFill();
    const stale = view !== null && this.deps.now() - view.readAtMs > FUNDING_HEAT_STALE_AFTER_PERIODS * FUNDING_HEAT_ACTIVE_S * 1000;
    // Without a copy the answer is the same whatever the time, so its key holds no clock.
    const key = `${days}-${view?.readAtMs ?? 'none'}${stale ? '-stale' : ''}${historyFillKey(fill)}`;
    const held = this.held.get(days);
    if (held?.key === key) return held.answer;

    const answer: SerializedAnswer = {
      etag: `W/"perps-funding-heat-${key}"`,
      json: `{"success":true,"data":${JSON.stringify(buildHeat(view, days, this.deps.now(), fill))}}`,
    };
    this.held.set(days, { key, answer });
    return answer;
  }

  /** The view as the scheduler holds it, checked once per copy (a value that does not parse is treated as no copy). */
  private parseView(computedAt: string, data: unknown): FundingHeatView | null {
    if (this.parsed?.computedAt === computedAt) return this.parsed.view;
    const checked = fundingHeatViewSchema.safeParse(data);
    if (!checked.success) logDeduplicator.warn('Perps funding: a stored heat grid does not match its shape, it is left out');
    this.parsed = { computedAt, view: checked.success ? checked.data : null };
    return this.parsed.view;
  }
}
