import { BaseApiService } from '../../../core/base.api.service';

/**
 * Hyperliquid `/info` reads of the Priority fees Overview: the live state of the gossip auctions
 * (`gossipPriorityAuctionStatus`) and daily candles (`candleSnapshot`, interval `1d`).
 *
 * Both go through `BaseApiService`, which counts them in the Hyperliquid weight meter: `gossipPriorityAuctionStatus`
 * has no documented weight and is counted 20 (the default), `candleSnapshot` 20 + 1 per 60 candles (263 days on 31 Dec 2026: 25).
 */
export class HyperliquidPriorityFeesClient extends BaseApiService {
  private static instance: HyperliquidPriorityFeesClient;

  constructor() {
    super((process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info');
  }

  public static getInstance(): HyperliquidPriorityFeesClient {
    if (!HyperliquidPriorityFeesClient.instance) HyperliquidPriorityFeesClient.instance = new HyperliquidPriorityFeesClient();
    return HyperliquidPriorityFeesClient.instance;
  }

  /** `[[previous winner IP per slot], [{ startTimeSeconds, durationSeconds, startGas, currentGas, endGas } per slot]]`. */
  public async gossipStatus(): Promise<unknown> {
    return this.post<unknown>('', { type: 'gossipPriorityAuctionStatus' });
  }

  /** The same read in one attempt: a fault does not multiply its weight. For the loop, which looks again by itself. */
  public gossipStatusOnce(): Promise<unknown> {
    return this.fetchWithTimeout<unknown>('', { method: 'POST', body: JSON.stringify({ type: 'gossipPriorityAuctionStatus' }) });
  }

  /** The daily candles of `coin` whose open time is within [startTime, endTime], oldest first. */
  public async dailyCandles(coin: string, startTime: number, endTime: number): Promise<unknown[]> {
    const data = await this.post<unknown>('', { type: 'candleSnapshot', req: { coin, interval: '1d', startTime, endTime } });
    if (!Array.isArray(data)) throw new Error('Unexpected candleSnapshot payload');
    return data;
  }
}
