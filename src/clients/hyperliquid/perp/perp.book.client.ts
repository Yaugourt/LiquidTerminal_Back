import { BaseApiService } from '../../../core/base.api.service';

/** How the levels are grouped: `nSigFigs` significant figures of the price (2 to 5), `mantissa` 2 or 5 only with 5 figures. */
export interface BookGrain {
  nSigFigs?: number;
  mantissa?: number;
}

/**
 * Hyperliquid `l2Book`: the 20 best levels a side of one market. Read by the Overview's order-cost panel when the
 * data indexer has no recorded book for a market, and by the Liquidity tab's books loop (exact book and aggregated
 * ones). Extends `BaseApiService`, so the weight meter counts every request (weight 2, `LIGHT_TYPES`).
 */
export class HyperliquidBookClient extends BaseApiService {
  private static instance: HyperliquidBookClient;

  constructor() {
    super((process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info');
  }

  public static getInstance(): HyperliquidBookClient {
    if (!HyperliquidBookClient.instance) HyperliquidBookClient.instance = new HyperliquidBookClient();
    return HyperliquidBookClient.instance;
  }

  /**
   * `{ coin, time, levels: [bids, asks] }`, a level being `{ px, sz, n }` (strings). A HIP-3 market is `dex:COIN`.
   * With a grain the levels are buckets of the price range (a request with no grain is the exact book).
   */
  public l2Book(coin: string, grain: BookGrain = {}): Promise<unknown> {
    return this.post<unknown>('', { type: 'l2Book', coin, ...grain });
  }
}
