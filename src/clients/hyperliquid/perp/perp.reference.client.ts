import { BaseApiService } from '../../../core/base.api.service';

/**
 * Hyperliquid `/info` reads of the Overview's reference data: the HIP-3 DEX
 * with their open interest caps (`perpDexs`), the markets at their cap
 * (`perpsAtOpenInterestCap`, per DEX), the ceilings of a DEX (`perpDexLimits`)
 * and the category of each HIP-3 market (`perpCategories`, which the data
 * indexer's relay does not answer), and the state of the deploy auction
 * (`perpDeployAuctionStatus`, read by the HIP-3 auction loop).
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

  /**
   * The deploy auction every HIP-3 deployer shares: `{ startTimeSeconds, durationSeconds, startGas, currentGas, endGas }`,
   * the three gas figures as strings in HYPE. Weight 20 (the meter's default for a type it has no special weight for).
   */
  public perpDeployAuctionStatus(): Promise<unknown> {
    return this.post<unknown>('', { type: 'perpDeployAuctionStatus' });
  }

  /**
   * The net deposit of one HIP-3 DEX: `{ totalNetDeposit }`, dollars as a string. Weight 20 (the meter's default for a
   * type with no special weight, pinned by a test).
   */
  public perpDexStatus(dex: string): Promise<unknown> {
    return this.post<unknown>('', { type: 'perpDexStatus', dex });
  }

  /**
   * The staking summary of one address (a DEX deployer): `{ delegated, undelegated, totalPendingWithdrawal,
   * nPendingWithdrawals }`, the amounts as strings in HYPE. Weight 20 (the meter's default, pinned by a test).
   */
  public delegatorSummary(user: string): Promise<unknown> {
    return this.post<unknown>('', { type: 'delegatorSummary', user });
  }

  /** `[market, category]` pairs of the HIP-3 markets. */
  public perpCategories(): Promise<unknown> {
    return this.post<unknown>('', { type: 'perpCategories' });
  }
}
