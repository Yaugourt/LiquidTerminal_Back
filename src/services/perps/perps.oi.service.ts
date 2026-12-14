import { PERPS_LIMITS_STALE_AFTER_MS } from '../../constants/perps.cache';
import { OI_SAMPLES_ACTIVE_S, OI_SAMPLES_IDLE_S, OI_SAMPLES_STALE_AFTER_PERIODS, OI_SAMPLES_VIEW_KEY } from '../../constants/perps.oi';
import type { HistoryFill } from '../../contracts/perps/history-fill';
import { oiSamplesSchema, type OiSamples } from '../../contracts/perps/oi';
import { viewScheduler, type ViewDef } from '../../core/viewScheduler';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { HistoryFillReader, historyFillKey } from './perps.history-fill.reader';
import { buildOi, buildOiSamples, oiSampleHours } from './perps.oi';
import { hourStartOf } from './perps.market-hourly';
import type { SerializedAnswer } from './perps.markets';
import type { LimitsView } from './perps.reference';
import { PerpsReferenceReader } from './perps.reference.reader';
import { PerpsSnapshotService, type PerpsSnapshot } from './perps.snapshot.service';

/** What the service leans on. Every one has a default; the tests give fakes. */
export interface OiDeps {
  repository: Pick<PerpMarketHourlyRepository, 'readOiSamples'>;
  scheduler: Pick<typeof viewScheduler, 'register' | 'peek'>;
  /** The market snapshot (a copy in RAM or Redis, never an upstream call); null when there is none. */
  snapshot: () => Promise<PerpsSnapshot | null>;
  /** The DEX ceilings the limits loop keeps in Redis (read by the reference reader at most once a minute); null when there is none. */
  limits: () => Promise<LimitsView | null>;
  /** How far the start-up fill of the hourly open interest is (a copy the fill keeps, never an upstream call). */
  historyFill: () => Promise<HistoryFill>;
  now: () => number;
}

const defaultDeps = (): OiDeps => ({
  repository: new PerpMarketHourlyRepository(),
  scheduler: viewScheduler,
  snapshot: () => PerpsSnapshotService.getInstance().get(),
  limits: async () => (await PerpsReferenceReader.getInstance().get()).limits,
  historyFill: () => HistoryFillReader.getInstance().get('oi'),
  now: Date.now,
});

interface Held {
  key: string;
  answer: SerializedAnswer;
}

/**
 * The answer of `GET /perps/oi`. The live figures are worked out from the market snapshot, once per snapshot;
 * the changes from one view of the scheduler (`perps:oi:samples:v1`): a single statement over our own hourly
 * table that reads every market's open interest at a dozen hours (the ones the 1 h, 24 h and 7 d changes look
 * back to), computed every 5 minutes while the Open interest tab is open and every 30 minutes otherwise, kept in
 * Redis. The DEX ceilings are a third input: the copy of the limits loop (`perpDexLimits`, every hour). A request
 * reads the last value, the snapshot and the copies, and starts neither a query nor an upstream call.
 */
export class PerpsOiService {
  private static instance: PerpsOiService;

  private held: Held | null = null;
  private parsed: { computedAt: string; samples: OiSamples | null } | null = null;

  constructor(private readonly deps: OiDeps = defaultDeps()) {}

  public static getInstance(): PerpsOiService {
    if (!PerpsOiService.instance) PerpsOiService.instance = new PerpsOiService();
    return PerpsOiService.instance;
  }

  /** `PERPS_OI_ENABLED=false` switches the view, `GET /perps/oi` and `GET /perps/oi/history` off. */
  public static enabled(): boolean {
    return enabledUnlessFalseEnv('PERPS_OI_ENABLED');
  }

  /** The scheduler's view of the hourly table's open interest samples. */
  public view(): ViewDef<OiSamples> {
    return {
      key: OI_SAMPLES_VIEW_KEY,
      cadence: { activeS: OI_SAMPLES_ACTIVE_S, idleS: OI_SAMPLES_IDLE_S },
      compute: () => this.compute(),
    };
  }

  /** Makes the scheduler know the view and keep it warm. A no-op when `PERPS_OI_ENABLED=false`. */
  public registerDefaults(): void {
    if (!PerpsOiService.enabled()) {
      logDeduplicator.info('Perps open interest disabled (PERPS_OI_ENABLED=false)');
      return;
    }
    this.deps.scheduler.register(this.view());
  }

  /** One pass over the table. Throws when it cannot be read, so the scheduler keeps the last value. */
  public async compute(): Promise<OiSamples> {
    const now = this.deps.now();
    const toHour = hourStartOf(now);
    return buildOiSamples(await this.deps.repository.readOiSamples(oiSampleHours(toHour)), toHour, now);
  }

  /**
   * The serialized answer, built once per snapshot and copy of the samples. Null when there is no market
   * snapshot (no block can say anything then) or the page is switched off: a 503. The samples alone never make
   * an answer: every block also needs the market list.
   */
  public async get(): Promise<SerializedAnswer | null> {
    if (!PerpsOiService.enabled()) return null;
    const snapshot = await this.deps.snapshot();
    if (!snapshot) return null;
    const result = await this.deps.scheduler.peek(this.view());
    const samples = result ? this.parseSamples(result.computedAt, result.data) : null;
    // A copy that cannot be read is no copy: the block says it is not read, the others are untouched.
    const limits = await this.deps.limits().catch(() => null);
    const fill = await this.deps.historyFill();

    const now = this.deps.now();
    const stale = samples !== null && now - samples.readAtMs > OI_SAMPLES_STALE_AFTER_PERIODS * OI_SAMPLES_ACTIVE_S * 1000;
    // Only a copy that exists changes the key, so an answer without limits keeps the key it had before they were read.
    const limitsStale = limits !== null && now - limits.readAt > PERPS_LIMITS_STALE_AFTER_MS;
    const key = `${snapshot.seq}.${snapshot.rev}-${samples?.readAtMs ?? 'none'}${stale ? '-stale' : ''}${limits ? `-l${limits.readAt}${limitsStale ? '-stale' : ''}` : ''}${historyFillKey(fill)}`;
    if (this.held?.key === key) return this.held.answer;

    const answer: SerializedAnswer = {
      etag: `W/"perps-oi-${key}"`,
      json: `{"success":true,"data":${JSON.stringify(buildOi(snapshot, samples, now, limits, fill))}}`,
    };
    this.held = { key, answer };
    return answer;
  }

  /** The view as the scheduler holds it, checked once per copy (a value that does not parse is treated as no copy). */
  private parseSamples(computedAt: string, data: unknown): OiSamples | null {
    if (this.parsed?.computedAt === computedAt) return this.parsed.samples;
    const checked = oiSamplesSchema.safeParse(data);
    if (!checked.success) logDeduplicator.warn('Perps open interest: stored samples do not match their shape, they are left out');
    this.parsed = { computedAt, samples: checked.success ? checked.data : null };
    return this.parsed.samples;
  }
}
