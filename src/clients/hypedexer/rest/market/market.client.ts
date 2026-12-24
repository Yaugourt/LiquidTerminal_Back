import { CircuitBreakerService } from '../../../../core/circuit.breaker.service';
import { HYPEDEXER_API_URL, hypedexerJsonHeaders } from '../shared/hypedexer-api.config';
import { HypeDexerBaseClient } from '../shared/hypedexer-base.client';

/** A coin as the provider's path takes it: "BTC", "xyz:XYZ100", "kPEPE". Nothing that could change the path. */
const COIN = /^[A-Za-z0-9:._-]{1,40}$/;

/**
 * HypeDexer REST, market history. Only the hourly slippage is read, by the
 * Overview's order-cost loop (never by a request).
 */
export class HypeDexerMarketClient extends HypeDexerBaseClient {
  private static instance: HypeDexerMarketClient;
  private readonly circuitBreaker = CircuitBreakerService.getInstance('hypedexer-market');

  private constructor() {
    super(HYPEDEXER_API_URL, hypedexerJsonHeaders);
  }

  public static getInstance(): HypeDexerMarketClient {
    if (!HypeDexerMarketClient.instance) HypeDexerMarketClient.instance = new HypeDexerMarketClient();
    return HypeDexerMarketClient.instance;
  }

  /**
   * The hourly buckets of the cost of a market order of $10 K, $100 K and $1 M
   * (one call prices the three sizes), from `startTimeMs`, oldest first; the
   * last bucket is the hour in progress. An empty list means the provider has
   * no recorded book for the coin. Measured 2026-12-06: 3 credits for one or
   * two buckets, 2 for none (2 + 1 per 10 rows).
   */
  public getHourlySlippage(coin: string, startTimeMs: number): Promise<unknown> {
    if (!COIN.test(coin)) throw new Error('Invalid coin for the slippage read');
    const start = new Date(startTimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const path = `/market/slippage/${coin}?start_time=${start}&interval=1h`;
    return this.circuitBreaker.execute(() => this.getUnwrapped<unknown>(path));
  }
}
