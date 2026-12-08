import { BaseApiService } from '../../../core/base.api.service';

/**
 * Hyperliquid `/info` reads of the Overview's reference data: the HIP-3 DEX
 * with their open interest caps (`perpDexs`), the markets at their cap
 * (`perpsAtOpenInterestCap`, per DEX), the ceilings of a DEX (`perpDexLimits`)
 * and the category of each HIP-3 market (`perpCategories`, which the data
 * indexer's relay does not answer).
 *
 * Extends `BaseApiService`, so the weight meter counts every request at the
 * documented 20. The answers are returned as they come: `perps.reference.ts`
 * checks their shape.
 */
export class HyperliquidReferenceClient extends BaseApiService {
  private static instance: HyperliquidReferenceClient;

  constructor() {
    super((process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info');
  }

  public static getInstance(): HyperliquidReferenceClient {
    if (!HyperliquidReferenceClient.instance) HyperliquidReferenceClient.instance = new HyperliquidReferenceClient();
    return HyperliquidReferenceClient.instance;
  }

  /** Every perp DEX; the first entry is null (the main DEX). */
  public perpDexs(): Promise<unknown> {
    return this.post<unknown>('', { type: 'perpDexs' });
  }

  /** The markets at their open interest cap on one DEX (the main one without `dex`). */
  public perpsAtOpenInterestCap(dex?: string): Promise<unknown> {
    return this.post<unknown>('', dex === undefined ? { type: 'perpsAtOpenInterestCap' } : { type: 'perpsAtOpenInterestCap', dex });
  }

  /** The ceilings of one HIP-3 DEX: total open interest cap, transfer cap, and the cap of each market, in dollars. */
  public perpDexLimits(dex: string): Promise<unknown> {
    return this.post<unknown>('', { type: 'perpDexLimits', dex });
  }

  /** `[market, category]` pairs of the HIP-3 markets. */
  public perpCategories(): Promise<unknown> {
    return this.post<unknown>('', { type: 'perpCategories' });
  }
}
