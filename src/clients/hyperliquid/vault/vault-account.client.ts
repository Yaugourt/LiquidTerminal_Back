import { BaseApiService } from '../../../core/base.api.service';

/**
 * Hyperliquid `/info` reads of the Vaults section: `vaultDetails`, `borrowLendUserState` and `userNonFundingLedgerUpdates`
 * weigh 20, `clearinghouseState` 2 (counted by `BaseApiService`). ONE attempt each: a failed read is tried again by the next
 * request or the next tick, never inside the call, so a fault does not multiply the weight.
 */
export class HyperliquidVaultAccountClient extends BaseApiService {
  private static instance: HyperliquidVaultAccountClient;

  constructor() {
    super((process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info');
  }

  public static getInstance(): HyperliquidVaultAccountClient {
    if (!HyperliquidVaultAccountClient.instance) HyperliquidVaultAccountClient.instance = new HyperliquidVaultAccountClient();
    return HyperliquidVaultAccountClient.instance;
  }

  public details(vaultAddress: string): Promise<unknown> {
    return this.info({ type: 'vaultDetails', vaultAddress });
  }

  public perpAccount(user: string): Promise<unknown> {
    return this.info({ type: 'clearinghouseState', user });
  }

  public lending(user: string): Promise<unknown> {
    return this.info({ type: 'borrowLendUserState', user });
  }

  /** Rows from `startTime` (included), oldest first, 2,000 at most. */
  public ledger(user: string, startTime: number): Promise<unknown> {
    return this.info({ type: 'userNonFundingLedgerUpdates', user, startTime });
  }

  private info(body: Record<string, unknown>): Promise<unknown> {
    return this.fetchWithTimeout<unknown>('', { method: 'POST', body: JSON.stringify(body) }, 10_000);
  }
}
