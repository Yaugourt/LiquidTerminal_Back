import { BaseApiService } from '../../../core/base.api.service';

/**
 * Hyperliquid `/info` reads of the HYPE section. All go through `BaseApiService`, which counts their weight: 2 for
 * `spotClearinghouseState`, 20 for `tokenDetails` (5.2 MB), `validatorSummaries` and `delegatorSummary`, 20 + 1 per 60
 * candles for `candleSnapshot`, 20 + 1 per 20 rows for `userFillsByTime`.
 */
export class HyperliquidHypeClient extends BaseApiService {
  private static instance: HyperliquidHypeClient;

  constructor() {
    super((process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info');
  }

  public static getInstance(): HyperliquidHypeClient {
    if (!HyperliquidHypeClient.instance) HyperliquidHypeClient.instance = new HyperliquidHypeClient();
    return HyperliquidHypeClient.instance;
  }

  public tokenDetails(tokenId: string): Promise<unknown> {
    return this.post<unknown>('', { type: 'tokenDetails', tokenId });
  }

  public spotMeta(): Promise<unknown> {
    return this.post<unknown>('', { type: 'spotMeta' });
  }

  public spotBalances(user: string): Promise<unknown> {
    return this.post<unknown>('', { type: 'spotClearinghouseState', user });
  }

  public validatorSummaries(): Promise<unknown> {
    return this.post<unknown>('', { type: 'validatorSummaries' });
  }

  public delegatorSummary(user: string): Promise<unknown> {
    return this.post<unknown>('', { type: 'delegatorSummary', user });
  }

  public dailyCandles(coin: string, startTime: number, endTime: number): Promise<unknown> {
    return this.post<unknown>('', { type: 'candleSnapshot', req: { coin, interval: '1d', startTime, endTime } });
  }

  /** Fills from `startTime` to `endTime` (both included), oldest first, 2,000 at most. */
  public async fillsByTime(user: string, startTime: number, endTime: number): Promise<{ time: number }[]> {
    const rows = await this.post<unknown>('', { type: 'userFillsByTime', user, startTime, endTime });
    if (!Array.isArray(rows)) throw new Error('Unexpected userFillsByTime payload');
    return rows as { time: number }[];
  }
}
