import { BaseApiService } from '../../../core/base.api.service';
import { HIP4_READ_TIMEOUT_MS } from '../../../constants/hip4';

/**
 * Hyperliquid `/info` reads of the HIP-4 section (outcome markets): the market list (`outcomeMeta`, about 100 KB), the
 * registry of the templates the markets are made from (`outcomeTemplates`, about 58 KB) and the result of one outcome
 * (`settledOutcome`). The data indexer's relay answers none of them ("Unknown type", measured 2026-12-08), so these are
 * Hyperliquid's own, read directly by the section's loops behind the 800 gate. And the hourly candles of a side coin
 * (`candleSnapshot`), which the relay does serve: this is their fallback when it fails.
 *
 * Extends `BaseApiService`, so the weight meter counts every request at the documented 20. One attempt, no retry: the
 * shared client retries a 502, 503 or 504 three times, which would triple the weight of the call in its minute (60
 * instead of 20); the loop looks again a minute later. The answers are returned as they come: `hip4.markets.ts` checks
 * their shape.
 */
export class HyperliquidOutcomeClient extends BaseApiService {
  private static instance: HyperliquidOutcomeClient;

  constructor() {
    super((process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info');
  }

  public static getInstance(): HyperliquidOutcomeClient {
    if (!HyperliquidOutcomeClient.instance) HyperliquidOutcomeClient.instance = new HyperliquidOutcomeClient();
    return HyperliquidOutcomeClient.instance;
  }

  /** The outcomes, the questions that group them, and the registry of deployers. */
  public outcomeMeta(): Promise<unknown> {
    return this.postOnce({ type: 'outcomeMeta' });
  }

  /** The registry of templates: for each one its title and rules formats and the type of each keyword. */
  public outcomeTemplates(): Promise<unknown> {
    return this.postOnce({ type: 'outcomeTemplates' });
  }

  /**
   * What an outcome was settled to; `null` while it is not. The only source for a market that is not one of the
   * protocol's recurring ones, and the relay does not serve this type either.
   */
  public settledOutcome(outcome: number): Promise<unknown> {
    return this.postOnce({ type: 'settledOutcome', outcome });
  }

  /** The hourly candles of a side coin whose open time is within [startTime, endTime]; a settled coin is answered HTTP 500. */
  public candleSnapshot(coin: string, startTime: number, endTime: number): Promise<unknown> {
    return this.postOnce({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime, endTime } });
  }

  private postOnce(body: Record<string, unknown>): Promise<unknown> {
    return this.fetchWithTimeout<unknown>('', { method: 'POST', body: JSON.stringify(body) }, HIP4_READ_TIMEOUT_MS);
  }
}
