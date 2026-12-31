import { HypeDexerInfoClient } from '../../clients/hypedexer/rest/info/info.client';
import { catchUpMinute } from '../../clients/hyperliquid/catch-up';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidSeriesClient } from '../../clients/hyperliquid/perp/perp.series.client';
import { FUNDING_PAID_SOURCE_HYPEDEXER, FUNDING_PAID_SOURCE_HYPERLIQUID } from '../../constants/perps.funding-paid';
import {
  FUNDING_FILL_CHUNK_HOURS,
  FUNDING_FILL_HL_ROOM_POLL_MS,
  FUNDING_FILL_HL_ROOM_WAIT_MS,
  FUNDING_FILL_LOCK,
  FUNDING_FILL_NATIVE_SPACING_MS,
  fundingFillHlSpacingMs,
  historyFillDays,
  historyFillEnabled,
} from '../../constants/perps.history-fill';
import { PerpMarketHourlyRepository } from '../../repositories/prisma/perp-market-hourly.repository';
import { infoSourceEnv, type InfoSourceSetting } from '../../utils/env';
import { hyperliquidWeight } from '../../utils/hyperliquid-weight-meter';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { fundingFillWindow, paymentWindowOf, relayPayments } from './perps.funding-fill';
import { paidRowsOf, parsePayments, type Payment } from './perps.funding-paid';
import { HOUR_MS } from './perps.history';
import { chunkSpan, missingSpan, type FillMarket, type HourSpan } from './perps.history-fill';
import { FillDeferred, HistoryFillJob, type FillJobConfig, type FillJobDeps } from './perps.history-fill.runner';
import { ReferenceDeferred, relayFirstRead } from './perps.reference.service';

export { relayPayments };

/** The two lanes of the funding fill: native markets through the data provider's relay, HIP-3 markets through Hyperliquid. */
const NATIVE_LANE = 'native';
const HIP3_LANE = 'hip3';

/** `fundingHistory` weighs 1 more for this many rows. */
const ROWS_A_WEIGHT = 20;

/** The payments of one window and who answered them (the source decides the `source` of the rows it creates). */
export interface PaymentsRead {
  payments: Payment[];
  source: typeof FUNDING_PAID_SOURCE_HYPEDEXER | typeof FUNDING_PAID_SOURCE_HYPERLIQUID;
}

/** What the fill leans on. Every one has a default; the tests give fakes. */
export interface FundingFillDeps {
  repository: Pick<PerpMarketHourlyRepository, 'readPresentHours' | 'fillPaidHours'>;
  /** The data provider's `/info` relay (native markets only). */
  relay: { fundingHistory(coin: string, startTime: number, endTime?: number): Promise<unknown[]> };
  hyperliquid: { fundingHistory(coin: string, startTime: number, endTime?: number): Promise<Payment[]> };
  /** Whether Hyperliquid's weight has room (the 800 gate of BK-L-28). */
  hasRoom: () => boolean;
  /** Whether a call of this weight, the most and the least, may be sent now: it takes only what the live reads leave. */
  catchUp: (most: number, least: number) => boolean;
  /** `relay` (default): native markets ask the data provider first. `hyperliquid`: every market asks Hyperliquid. */
  source: InfoSourceSetting;
  depthDays: number;
  hlSpacingMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps = (): FundingFillDeps => ({
  repository: new PerpMarketHourlyRepository(),
  relay: HypeDexerInfoClient.getInstance(),
  hyperliquid: HyperliquidSeriesClient.getInstance(),
  hasRoom: hyperliquidHasRoom,
  catchUp: (most, least) => catchUpMinute.take('funding-fill', most, least),
  source: infoSourceEnv('PERPS_FUNDING_FILL_SOURCE'),
  depthDays: historyFillDays('funding'),
  hlSpacingMs: fundingFillHlSpacingMs(),
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/**
 * Hyperliquid calls of the fill, one at a time and `spacingMs` apart whichever lane makes them, each only in a place of
 * the catch-up reads (`catch-up.ts`): after the live reads, and in the 44 a minute it shares with the genesis of the bridge
 * reserves, which is what keeps the worst minute of the budget (docs/DATA_BUDGET.md section 4.1) under its rule. A call that
 * finds no place for `FUNDING_FILL_HL_ROOM_WAIT_MS` is not made (`FillDeferred`): its market is left for the next pass.
 */
export class HyperliquidPacer {
  private tail: Promise<unknown> = Promise.resolve();
  private lastAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly spacingMs: number,
    private readonly mayRead: (most: number, least: number) => boolean,
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void>
  ) {}

  /** Resolves when the caller may send its call, of `rows` rows at most, now; callers are served in the order they ask. */
  public turn(rows = 0): Promise<void> {
    const next = this.tail.then(() => this.wait(rows));
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async wait(rows: number): Promise<void> {
    const least = hyperliquidWeight('fundingHistory');
    const rest = this.lastAt + this.spacingMs - this.now();
    if (rest > 0) await this.sleep(rest);
    const giveUpAt = this.now() + FUNDING_FILL_HL_ROOM_WAIT_MS;
    while (!this.mayRead(least + Math.floor(rows / ROWS_A_WEIGHT), least)) {
      if (this.now() >= giveUpAt) throw new FillDeferred('Hyperliquid weight has no room for the funding fill');
      await this.sleep(FUNDING_FILL_HL_ROOM_POLL_MS);
    }
    this.lastAt = this.now();
  }
}

/**
 * The funding fill: 14 days (the setting) of paid hourly funding rates of every market, once, when the server starts.
 *
 * - Native markets: the data provider's `/info` relay first (one call per window, 3 credits by the rule applied to relayed
 *   calls, not measured for this type), Hyperliquid when the relay fails. HIP-3 markets: Hyperliquid (the relay answers
 *   them empty). Hyperliquid calls are one a minute at most (`HyperliquidPacer`) and give way to the live reads.
 * - A window of at most 480 hours is one call (14 days is 336 rows: weight 36). The rows go to the table through
 *   `fillPaidHours`: they fill hours with no paid rate and never replace one a tail loop wrote.
 * - Off with `PERPS_FUNDING_FILL_ENABLED=false`; `PERPS_FUNDING_FILL_DAYS` is the depth (1 to 30).
 */
export function fundingFillConfig(deps: FundingFillDeps): FillJobConfig {
  const pacer = new HyperliquidPacer(deps.hlSpacingMs, deps.catchUp, deps.now, deps.sleep);
  const fromHyperliquid = async (market: FillMarket, startTime: number, endTime: number): Promise<PaymentsRead> => {
    await pacer.turn(Math.ceil((endTime - startTime) / HOUR_MS));
    return { payments: parsePayments(await deps.hyperliquid.fundingHistory(market.id, startTime, endTime)).payments, source: FUNDING_PAID_SOURCE_HYPERLIQUID };
  };
  const readFromRelayFirst = relayFirstRead(deps.hasRoom);
  const readNative = async (market: FillMarket, startTime: number, endTime: number): Promise<PaymentsRead> => {
    try {
      const { answer } = await readFromRelayFirst<PaymentsRead>(
        'fundingHistory',
        deps.source === 'relay'
          ? async () => ({ payments: relayPayments(await deps.relay.fundingHistory(market.id, startTime, endTime), market.id), source: FUNDING_PAID_SOURCE_HYPEDEXER })
          : null,
        () => fromHyperliquid(market, startTime, endTime)
      );
      return answer;
    } catch (error) {
      throw error instanceof ReferenceDeferred ? new FillDeferred(error.message) : error;
    }
  };

  return {
    kind: 'funding',
    depthDays: deps.depthDays,
    lockKey: FUNDING_FILL_LOCK,
    lanes: { [NATIVE_LANE]: { spacingMs: FUNDING_FILL_NATIVE_SPACING_MS }, [HIP3_LANE]: { spacingMs: 0 } },
    laneOf: (market) => (market.dex === '' ? NATIVE_LANE : HIP3_LANE),
    plan: async (markets, now) => {
      const { firstHour, lastHour } = fundingFillWindow(now, deps.depthDays);
      const present = await deps.repository.readPresentHours('funding_paid', firstHour, lastHour);
      const plan = new Map<string, HourSpan>();
      for (const market of markets) {
        const span = missingSpan(present.get(market.id), firstHour, lastHour);
        if (span) plan.set(market.id, span);
      }
      return plan;
    },
    read: async (market, span) => {
      for (const chunk of chunkSpan(span, FUNDING_FILL_CHUNK_HOURS)) {
        const window = paymentWindowOf(chunk);
        const { payments, source } = market.dex === '' ? await readNative(market, window.startTime, window.endTime) : await fromHyperliquid(market, window.startTime, window.endTime);
        const rows = paidRowsOf(market, payments, window, source);
        if (rows.length > 0) await deps.repository.fillPaidHours(rows);
      }
    },
  };
}

/**
 * The funding fill as a service of the client initializer (`startPolling` / `stopPolling`). With its switch off no job,
 * no client and no call exists.
 */
export class PerpsFundingFillService {
  private static instance: PerpsFundingFillService;

  private job: HistoryFillJob | null = null;

  constructor(
    private readonly fillDeps?: FundingFillDeps,
    private readonly jobDeps?: FillJobDeps
  ) {}

  public static getInstance(): PerpsFundingFillService {
    if (!PerpsFundingFillService.instance) PerpsFundingFillService.instance = new PerpsFundingFillService();
    return PerpsFundingFillService.instance;
  }

  public static enabled(): boolean {
    return historyFillEnabled('funding');
  }

  public startPolling(): void {
    if (!PerpsFundingFillService.enabled()) {
      logDeduplicator.info('Perps funding history fill disabled (PERPS_FUNDING_FILL_ENABLED=false)');
      return;
    }
    const deps = this.fillDeps ?? defaultDeps();
    this.job ??= new HistoryFillJob(fundingFillConfig(deps), this.jobDeps);
    this.job.start();
    logDeduplicator.info('Perps funding history fill scheduled', { depthDays: deps.depthDays, source: deps.source });
  }

  public stopPolling(): void {
    this.job?.stop();
  }
}
