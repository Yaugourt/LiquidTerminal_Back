import { BaseApiService } from '../../../core/base.api.service';

/**
 * Hyperliquid `/info` reads of the Stablecoins section, counted by `BaseApiService`: `spotClearinghouseState` and `l2Book`
 * weigh 2, `userNonFundingLedgerUpdates` and `tokenDetails` 20, `candleSnapshot` 20 + 1 per 60 candles. ONE attempt each: a failed read is
 * tried again by the next request, never inside the call, so a fault does not multiply the weight.
 */
export class HyperliquidStableClient extends BaseApiService {
  private static instance: HyperliquidStableClient;

  constructor() {
    super((process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info');
  }

  public static getInstance(): HyperliquidStableClient {
    if (!HyperliquidStableClient.instance) HyperliquidStableClient.instance = new HyperliquidStableClient();
    return HyperliquidStableClient.instance;
  }

  public spotBalances(user: string): Promise<unknown> {
    return this.info({ type: 'spotClearinghouseState', user });
  }

  public tokenDetails(tokenId: string): Promise<unknown> {
    return this.info({ type: 'tokenDetails', tokenId });
  }

  public book(coin: string): Promise<unknown> {
    return this.info({ type: 'l2Book', coin });
  }

  public candles(coin: string, interval: '1h' | '1d', startTime: number, endTime: number): Promise<unknown> {
    return this.info({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } });
  }

  /** Rows from `startTime` (included), oldest first, 2,000 at most. */
  public ledger(user: string, startTime: number, endTime?: number): Promise<unknown> {
    return this.info({ type: 'userNonFundingLedgerUpdates', user, startTime, ...(endTime === undefined ? {} : { endTime }) });
  }

  private info(body: Record<string, unknown>): Promise<unknown> {
    return this.fetchWithTimeout<unknown>('', { method: 'POST', body: JSON.stringify(body) }, 10_000);
  }
}
