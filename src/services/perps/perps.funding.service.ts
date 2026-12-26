import { FUNDING_HISTORY_ACTIVE_S, FUNDING_HISTORY_IDLE_S, FUNDING_HISTORY_STALE_AFTER_PERIODS, FUNDING_HISTORY_VIEW_KEY } from '../../constants/perps.funding';
import { fundingDigestSchema, type FundingDigest } from '../../contracts/perps/funding';
import type { HistoryFill } from '../../contracts/perps/history-fill';
import { viewScheduler, type ViewDef } from '../../core/viewScheduler';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { buildFunding } from './perps.funding';
import { HistoryFillReader, historyFillKey } from './perps.history-fill.reader';
import { hourStartOf } from './perps.market-hourly';
import type { SerializedAnswer } from './perps.markets';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface FundingDeps {
  repository: Pick<PerpMarketHourlyRepository, 'readFundingDigest'>;
  scheduler: Pick<typeof viewScheduler, 'register' | 'peek'>;
  /** The market snapshot (a copy in RAM or Redis, never an upstream call); null when there is none. */
  snapshot: () => Promise<PerpsSnapshot | null>;
  /** How far the start-up fill of the paid rates is (a copy the fill keeps, never an upstream call). */
  historyFill: () => Promise<HistoryFill>;
  now: () => number;
}

const defaultDeps = (): FundingDeps => ({
  repository: new PerpMarketHourlyRepository(),
  scheduler: viewScheduler,
  snapshot: () => PerpsSnapshotService.getInstance().get(),
  historyFill: () => HistoryFillReader.getInstance().get('funding'),
  now: Date.now,
});

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /perps/funding`. The live blocks are worked out from the market snapshot, once per
 * snapshot; the history blocks from one view of the scheduler (`perps:funding:history:v1`): a single
 * statement over our own hourly table (`readFundingDigest`, all markets and the three windows at once),
 * computed every 5 minutes while the Funding tab is open and every 30 minutes otherwise, kept in Redis. A
 * request reads the last value and the snapshot, and starts neither a query nor an upstream call.
 */
export class PerpsFundingService {
  private static instance: PerpsFundingService;

  private held: Held | null = null;
  private parsed: { computedAt: string; digest: FundingDigest | null } | null = null;

  constructor(private readonly deps: FundingDeps = defaultDeps()) {}

  public static getInstance(): PerpsFundingService {
    if (!PerpsFundingService.instance) PerpsFundingService.instance = new PerpsFundingService();
    return PerpsFundingService.instance;
  }

  public static enabled(): boolean {
    return enabledUnlessFalseEnv('PERPS_FUNDING_ENABLED');
  }

  /** The scheduler's view of the hourly table's funding. */
  public view(): ViewDef<FundingDigest> {
    return {
      key: FUNDING_HISTORY_VIEW_KEY,
      cadence: { activeS: FUNDING_HISTORY_ACTIVE_S, idleS: FUNDING_HISTORY_IDLE_S },
      compute: () => this.compute(),
    };
  }

  /** Makes the scheduler know the view and keep it warm. A no-op when `PERPS_FUNDING_ENABLED=false`. */
  public registerDefaults(): void {
    if (!PerpsFundingService.enabled()) {
      logDeduplicator.info('Perps funding history disabled (PERPS_FUNDING_ENABLED=false)');
      return;
    }
    this.deps.scheduler.register(this.view());
  }

  /** One pass over the table. Throws when it cannot be read, so the scheduler keeps the last value. */
  public async compute(): Promise<FundingDigest> {
    const now = this.deps.now();
    const toHourMs = hourStartOf(now);
    return { readAtMs: now, toHourMs, markets: await this.deps.repository.readFundingDigest(toHourMs) };
  }

  /**
   * The serialized answer, built once per snapshot and copy of the history. Null when there is no market
   * snapshot (no block can say anything then) or the page is switched off: a 503. The history alone never
   * makes an answer: every one of its blocks also needs the market list.
   */
  public async get(): Promise<SerializedAnswer | null> {
    if (!PerpsFundingService.enabled()) return null;
    const snapshot = await this.deps.snapshot();
    if (!snapshot) return null;
    const result = await this.deps.scheduler.peek(this.view());
    const digest = result ? this.parseDigest(result.computedAt, result.data) : null;
    const fill = await this.deps.historyFill();

    const now = this.deps.now();
    const stale = digest !== null && now - digest.readAtMs > FUNDING_HISTORY_STALE_AFTER_PERIODS * FUNDING_HISTORY_ACTIVE_S * 1000;
    const key = `${snapshot.seq}.${snapshot.rev}-${digest?.readAtMs ?? 'none'}${stale ? '-stale' : ''}${historyFillKey(fill)}`;
    if (this.held?.key === key) return this.held.answer;

    const answer: SerializedAnswer = {
      etag: `W/"perps-funding-${key}"`,
      json: `{"success":true,"data":${JSON.stringify(buildFunding(snapshot, digest, now, fill))}}`,
    };
    this.held = { key, answer };
    return answer;
  }

  /** The view as the scheduler holds it, checked once per copy (a value that does not parse is treated as no copy). */
  private parseDigest(computedAt: string, data: unknown): FundingDigest | null {
    if (this.parsed?.computedAt === computedAt) return this.parsed.digest;
    const checked = fundingDigestSchema.safeParse(data);
    if (!checked.success) logDeduplicator.warn('Perps funding: a stored history does not match its shape, it is left out');
    this.parsed = { computedAt, digest: checked.success ? checked.data : null };
    return this.parsed.digest;
  }
}
