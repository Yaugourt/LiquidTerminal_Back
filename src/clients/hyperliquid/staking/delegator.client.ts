import { BaseApiService } from '../../../core/base.api.service';

/**
 * Hyperliquid `/info` reads of one staking address: `delegatorSummary` and `delegations` weigh 20, `delegatorHistory` and
 * `delegatorRewards` 20 plus 1 per 20 rows (counted by `BaseApiService`). ONE attempt each: a failed read is tried again by a
 * later tick of the loop, never inside the call, so a fault does not multiply the weight.
 */
export class HyperliquidDelegatorClient extends BaseApiService {
  private static instance: HyperliquidDelegatorClient;

  constructor() {
    super((process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info');
  }

  public static getInstance(): HyperliquidDelegatorClient {
    if (!HyperliquidDelegatorClient.instance) HyperliquidDelegatorClient.instance = new HyperliquidDelegatorClient();
    return HyperliquidDelegatorClient.instance;
  }

  public read(type: 'delegatorSummary' | 'delegations' | 'delegatorHistory' | 'delegatorRewards', user: string): Promise<unknown> {
    return this.fetchWithTimeout<unknown>('', { method: 'POST', body: JSON.stringify({ type, user }) }, 10_000);
  }
}
