import { BaseApiService } from '../../../core/base.api.service';
import type { Candle } from '../../hypedexer/rest/candles/candles.client';

/** One row of Hyperliquid's `fundingHistory`: the rate paid at `time`, a few milliseconds after the hour. */
export interface FundingHistoryRow {
  coin: string;
  fundingRate: string;
  premium: string;
  time: number;
}

/**
 * Hyperliquid `/info` reads of the Overview's hourly lines: `candleSnapshot`
 * (the fallback when the data indexer has no candle for a market, also of the
 * Spot section's daily volumes) and
 * `fundingHistory` (the data indexer answers empty for HIP-3 markets).
 *
 * Both go through `BaseApiService`, which counts every request in the
 * Hyperliquid weight meter (`hyperliquid-weight-meter.ts`) when it is sent and
 * adds the per-item extra when the answer is parsed: `candleSnapshot` 20 + 1 per
 * 60 candles (168 candles: 22), `fundingHistory` 20 + 1 per 20 rows (169 rows: 28).
 */
export class HyperliquidSeriesClient extends BaseApiService {
  private static instance: HyperliquidSeriesClient;

  constructor() {
    super((process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info');
  }

  public static getInstance(): HyperliquidSeriesClient {
    if (!HyperliquidSeriesClient.instance) HyperliquidSeriesClient.instance = new HyperliquidSeriesClient();
    return HyperliquidSeriesClient.instance;
  }

  /** The candles of `coin` whose open time is within [startTime, endTime], oldest first; hourly unless said. */
  public async candleSnapshot(coin: string, startTime: number, endTime: number, interval: '1h' | '1d' = '1h'): Promise<Candle[]> {
    const data = await this.post<unknown>('', { type: 'candleSnapshot', req: { coin, interval, startTime, endTime } });
    if (!Array.isArray(data)) throw new Error('Unexpected candleSnapshot payload');
    return data as Candle[];
  }

  /**
   * The same candles with ONE attempt: a background job that bounds the calls of a run, and tries a failed one again
   * later (`services/candles/background-candles.ts`). A retry here would spend the weight again within the minute.
   */
  public async candleSnapshotOnce(coin: string, startTime: number, endTime: number, interval: '1h' | '1d'): Promise<Candle[]> {
    const data = await this.fetchWithTimeout<unknown>('', {
      method: 'POST',
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } }),
    });
    if (!Array.isArray(data)) throw new Error('Unexpected candleSnapshot payload');
    return data as Candle[];
  }

  /**
   * The funding rates paid to `coin` from `startTime` (to `endTime` when given, both inclusive), oldest first
   * (500 rows at most: 7 days are 169). A read bounded by `endTime` costs what its few rows cost.
   */
  public async fundingHistory(coin: string, startTime: number, endTime?: number): Promise<FundingHistoryRow[]> {
    const data = await this.post<unknown>('', { type: 'fundingHistory', coin, startTime, ...(endTime === undefined ? {} : { endTime }) });
    if (!Array.isArray(data)) throw new Error('Unexpected fundingHistory payload');
    return data as FundingHistoryRow[];
  }
}
