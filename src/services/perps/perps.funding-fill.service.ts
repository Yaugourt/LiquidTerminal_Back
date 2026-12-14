import { HypeDexerInfoClient } from '../../clients/hypedexer/rest/info/info.client';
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
import { logDeduplicator } from '../../utils/logDeduplicator';
import { fundingFillWindow, paymentWindowOf } from './perps.funding-fill';
import { paidRowsOf, parsePayments, type Payment } from './perps.funding-paid';
import { chunkSpan, missingSpan, type FillMarket, type HourSpan } from './perps.history-fill';
import { FillDeferred, HistoryFillJob, type FillJobConfig, type FillJobDeps } from './perps.history-fill.runner';
import { ReferenceDeferred, relayFirstRead } from './perps.reference.service';

/** The two lanes of the funding fill: native markets through the data provider's relay, HIP-3 markets through Hyperliquid. */
const NATIVE_LANE = 'native';
const HIP3_LANE = 'hip3';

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
  source: infoSourceEnv('PERPS_FUNDING_FILL_SOURCE'),
  depthDays: historyFillDays('funding'),
  hlSpacingMs: fundingFillHlSpacingMs(),
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/**
 * Hyperliquid calls of the fill, one at a time and `spacingMs` apart whichever lane makes them, each only while the
 * weight has room. The pace is what keeps the worst minute of the budget (docs/DATA_BUDGET.md section 4.1) under its
 * rule: one call is at most 44 weight, one a minute adds at most 44 to any minute. A call that finds no room for
 * `FUNDING_FILL_HL_ROOM_WAIT_MS` is not made (`FillDeferred`): its market is left for the next pass.
 */
export class HyperliquidPacer {
  private tail: Promise<unknown> = Promise.resolve();
  private lastAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly spacingMs: number,
    private readonly hasRoom: () => boolean,
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void>
  ) {}

  /** Resolves when the caller may send its call now; callers are served in the order they ask. */
  public turn(): Promise<void> {
    const next = this.tail.then(() => this.wait());
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async wait(): Promise<void> {
    const rest = this.lastAt + this.spacingMs - this.now();
    if (rest > 0) await this.sleep(rest);
    const giveUpAt = this.now() + FUNDING_FILL_HL_ROOM_WAIT_MS;
    while (!this.hasRoom()) {
      if (this.now() >= giveUpAt) throw new FillDeferred('Hyperliquid weight has no room for the funding fill');
      await this.sleep(FUNDING_FILL_HL_ROOM_POLL_MS);
    }
    this.lastAt = this.now();
  }
}

/**
 * The payments the data provider's relay answers for a native market, as a list the fill can use. Throws, so the read
 * falls back to Hyperliquid, when the answer is not a list of payments, names another market, or holds no payment
 * (a relay that answers an empty list for a market that has paid for days is not an answer).
 */
export function relayPayments(rows: readonly unknown[], market: string): Payment[] {
  for (const row of rows) {
    const coin = typeof row === 'object' && row !== null ? (row as Record<string, unknown>).coin : undefined;
    if (typeof coin === 'string' && coin.toLowerCase() !== market.toLowerCase()) throw new Error(`The relay answered another market (${coin}) for ${market}`);
  }
  const { payments } = parsePayments(rows);
  if (payments.length === 0) throw new Error(`The relay answered no payment for ${market}`);
  return payments;
}

/**
 * The funding fill: 14 days (the setting) of paid hourly funding rates of every market, once, when the server starts.
 *
 * - Native markets: the data provider's `/info` relay first (one call per window, 3 credits by the rule applied to relayed
 *   calls, not measured for this type), Hyperliquid when the relay fails. HIP-3 markets: Hyperliquid (the relay answers
 *   them empty). Hyperliquid calls are one a minute at most (`HyperliquidPacer`) and wait for the 800 gate.
 * - A window of at most 480 hours is one call (14 days is 336 rows: weight 36). The rows go to the table through
 *   `fillPaidHours`: they fill hours with no paid rate and never replace one a tail loop wrote.
 * - Off with `PERPS_FUNDING_FILL_ENABLED=false`; `PERPS_FUNDING_FILL_DAYS` is the depth (1 to 30).
 */
export function fundingFillConfig(deps: FundingFillDeps): FillJobConfig {
  const pacer = new HyperliquidPacer(deps.hlSpacingMs, deps.hasRoom, deps.now, deps.sleep);
  const fromHyperliquid = async (market: FillMarket, startTime: number, endTime: number): Promise<PaymentsRead> => {
    await pacer.turn();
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
