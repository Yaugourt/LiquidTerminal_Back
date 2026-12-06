import { BaseApiService } from '../../../core/base.api.service';

/**
 * Hyperliquid `l2Book`: the 20 best levels a side of one market. Used only
 * when the data indexer has no recorded book for a market of the Overview's
 * order-cost panel. Extends `BaseApiService`, so the weight meter counts every
 * request (weight 2).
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

  /** `{ coin, time, levels: [bids, asks] }`, a level being `{ px, sz, n }` (strings). A HIP-3 market is `dex:COIN`. */
  public l2Book(coin: string): Promise<unknown> {
    return this.post<unknown>('', { type: 'l2Book', coin });
  }
}
