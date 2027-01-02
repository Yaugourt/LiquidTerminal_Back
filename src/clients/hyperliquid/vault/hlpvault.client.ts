import { BaseApiService } from '../../../core/base.api.service';
import { VaultDetails } from '../../../types/vault.types';
import { CircuitBreakerService } from '../../../core/circuit.breaker.service';
import { RateLimiterService } from '../../../core/hyperLiquid.ratelimiter.service';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { startGuardedInterval } from '../../../utils/guardedInterval';
import { adaptiveReadGate } from '../fast-poll';
import { redisService } from '../../../core/redis.service';
import { HLP_DETAILS_KEY, HLP_DETAILS_STORE_MS } from '../../../constants/vaults';
import { vaultsEnabled } from '../../../utils/vaults-switches';

export class HyperliquidVaultClient extends BaseApiService {
  private static instance: HyperliquidVaultClient;
  private static readonly API_URL = (process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz') + '/info';
  private static readonly REQUEST_WEIGHT = 20; // Poids standard pour les requêtes info
  private static readonly MAX_WEIGHT_PER_MINUTE = 1200;
  private static readonly HLP_VAULT_ADDRESS = '0xdfc24b077bc1425ad1dea75bcb6f8158e10df303';
  private static readonly CACHE_KEY = 'vault:hlp:tvl';
  private static readonly UPDATE_CHANNEL = 'vault:hlp:updated';
  // 30 s (weight 20 → 40 a minute): HLP TVL, APR and PnL move slowly.
  /** Every 10 s while Hyperliquid weight has room, else every 30 s (as before 2026-10-30). */
  private static readonly UPDATE_INTERVAL = 10000;
  private static readonly SLOW_INTERVAL = 30000;
  private readonly shouldRead = adaptiveReadGate(HyperliquidVaultClient.SLOW_INTERVAL);
  /**
   * Safety TTL of the stored TVL (30 polls at 10 s, 10 at the slow 30 s): every poll rewrites it, so readers
   * see a value at most one poll old; if the poller stops or Hyperliquid keeps
   * failing, the value expires instead of being served frozen forever.
   */
  private static readonly CACHE_TTL_S = 300;

  private circuitBreaker: CircuitBreakerService;
  private rateLimiter: RateLimiterService;
  private lastUpdate: number = 0;
  private detailsStoredAt = 0;
  private pollingInterval: NodeJS.Timeout | null = null;

  private constructor() {
    super(HyperliquidVaultClient.API_URL);
    this.circuitBreaker = CircuitBreakerService.getInstance('vault');
    this.rateLimiter = RateLimiterService.getInstance('vault', {
      maxWeightPerMinute: HyperliquidVaultClient.MAX_WEIGHT_PER_MINUTE,
      requestWeight: HyperliquidVaultClient.REQUEST_WEIGHT
    });
  }

  public static getInstance(): HyperliquidVaultClient {
    if (!HyperliquidVaultClient.instance) {
      HyperliquidVaultClient.instance = new HyperliquidVaultClient();
    }
    return HyperliquidVaultClient.instance;
  }

  public startPolling(): void {
    if (this.pollingInterval) {
      logDeduplicator.warn('Vault polling already started');
      return;
    }

    logDeduplicator.info('Starting vault polling');
    this.pollingInterval = startGuardedInterval(
      'Vault polling',
      () => (this.shouldRead() ? this.updateHlpTvl() : Promise.resolve()),
      HyperliquidVaultClient.UPDATE_INTERVAL
    );
  }

  public stopPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
      logDeduplicator.info('Vault polling stopped');
    }
  }

  /**
   * Récupère les détails du vault pour une adresse donnée
   */
  public async getVaultDetailsRaw(address: string): Promise<VaultDetails> {
    return this.circuitBreaker.execute(() => 
      this.post<VaultDetails>('', {
        type: "vaultDetails",
        vaultAddress: address
      })
    );
  }

  /**
   * HLP TVL as readers see it (`vault:hlp:tvl`, rewritten by the poller every
   * 30 s). Only when the key is missing (poller not started yet, or failing
   * past the safety TTL) is Hyperliquid read here. 0 when nothing is known.
   */
  public async getHlpTvl(): Promise<number> {
    try {
      const cachedTvl = await redisService.get(HyperliquidVaultClient.CACHE_KEY);
      if (cachedTvl) {
        return parseFloat(cachedTvl);
      }
      return (await this.refreshHlpTvl()) ?? 0;
    } catch (error) {
      logDeduplicator.error('Error fetching HLP vault TVL:', {
        error: error instanceof Error ? error.message : String(error)
      });
      return 0;
    }
  }

  /**
   * Reads the TVL from Hyperliquid (latest point of the vault's day history)
   * and stores it under the safety TTL. Null when the answer has no day
   * history: the stored value is left as is. Throws on a failed call.
   */
  private async refreshHlpTvl(): Promise<number | null> {
    const vaultDetails = await this.getVaultDetailsRaw(HyperliquidVaultClient.HLP_VAULT_ADDRESS);

    await this.storeDetails(vaultDetails);

    // Trouver le portfolio "day"
    const dayPortfolio = vaultDetails.portfolio.find(([key]) => key === 'day');

    if (!dayPortfolio) {
      logDeduplicator.warn('No day portfolio found for HLP vault');
      return null;
    }

    const [_, portfolioData] = dayPortfolio;

    if (!portfolioData.accountValueHistory || portfolioData.accountValueHistory.length === 0) {
      logDeduplicator.warn('No account value history found for HLP vault day portfolio');
      return null;
    }

    // Trier par timestamp décroissant pour avoir la plus récente en premier
    const sortedHistory = [...portfolioData.accountValueHistory].sort((a, b) => b[0] - a[0]);
    const latestValue = parseFloat(sortedHistory[0][1]);
    if (!Number.isFinite(latestValue)) {
      logDeduplicator.warn('HLP vault day portfolio has no numeric account value');
      return null;
    }

    await redisService.set(
      HyperliquidVaultClient.CACHE_KEY,
      latestValue.toString(),
      HyperliquidVaultClient.CACHE_TTL_S
    );

    logDeduplicator.info('HLP vault TVL retrieved successfully', {
      tvl: latestValue,
      timestamp: sortedHistory[0][0]
    });

    return latestValue;
  }

  /**
   * Keeps the whole answer for the Vaults section (`/vaults/*`), once a minute at most: the same read, no extra weight.
   * Never fails the poll.
   */
  private async storeDetails(details: VaultDetails): Promise<void> {
    const now = Date.now();
    if (!vaultsEnabled() || now - this.detailsStoredAt < HLP_DETAILS_STORE_MS) return;
    try {
      await redisService.set(HLP_DETAILS_KEY, JSON.stringify({ readAt: now, data: details }));
      this.detailsStoredAt = now;
    } catch (error) {
      logDeduplicator.warn('Vaults section: the HLP details could not be stored', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Poller tick: always reads Hyperliquid (the stored value is what it
   * replaces, never a reason to skip the call), then tells readers.
   */
  private async updateHlpTvl(): Promise<void> {
    try {
      const tvl = await this.refreshHlpTvl();
      if (tvl === null) return;

      // Publier l'événement de mise à jour
      await redisService.publish(HyperliquidVaultClient.UPDATE_CHANNEL, JSON.stringify({
        type: 'DATA_UPDATED',
        timestamp: Date.now()
      }));

      this.lastUpdate = Date.now();

      logDeduplicator.info('HLP vault TVL updated', { tvl });
    } catch (error) {
      logDeduplicator.error('Failed to update HLP vault TVL:', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Vérifie si une requête peut être effectuée selon les rate limits
   * @param ip Adresse IP du client
   */
  public checkRateLimit(ip: string): boolean {
    return this.rateLimiter.checkRateLimit(ip);
  }

  /**
   * Retourne le poids de la requête pour le rate limiting
   */
  public static getRequestWeight(): number {
    return HyperliquidVaultClient.REQUEST_WEIGHT;
  }
} 