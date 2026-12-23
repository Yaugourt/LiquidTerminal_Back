import { BaseApiService } from '../../../core/base.api.service';
import { VaultData } from '../../../types/vault.types';
import { CircuitBreakerService } from '../../../core/circuit.breaker.service';
import { RateLimiterService } from '../../../core/hyperLiquid.ratelimiter.service';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { startGuardedInterval } from '../../../utils/guardedInterval';
import { redisService } from '../../../core/redis.service';
import { vaultsEnabled } from '../../../utils/vaults-switches';
import { digestVaults, VAULTS_DIGEST_KEY, VAULTS_DIGEST_META_KEY, type VaultsDigestMeta } from './vaults.digest';
import { createHash } from 'crypto';

export class HyperliquidVaultsClient extends BaseApiService {
  private static instance: HyperliquidVaultsClient;
  private static readonly API_URL = (process.env.HYPERLIQUID_STATS_URL || 'https://stats-data.hyperliquid.xyz/Mainnet') + '/vaults';
  private static readonly REQUEST_WEIGHT = 20;
  private static readonly MAX_WEIGHT_PER_MINUTE = 1200;
  private static readonly FILTERED_CACHE_KEY = 'vaults:filtered_list';
  // Same list but WITHOUT the isClosed exclusion — used to serve the
  // opt-in `includeClosed` view. The default key above stays open-only so
  // every existing consumer (TVL aggregations…) is unaffected.
  private static readonly ALL_CACHE_KEY = 'vaults:filtered_list_all';
  private static readonly UPDATE_CHANNEL = 'vaults:list:updated';
  private static readonly UPDATE_INTERVAL = 30000; // 30 seconds

  private circuitBreaker: CircuitBreakerService;
  private rateLimiter: RateLimiterService;
  private lastUpdate: number = 0;
  private pollingInterval: NodeJS.Timeout | null = null;
  /** `Last-Modified` of the file: when Hyperliquid wrote it, which can be tens of minutes before our read. */
  private fileAt: number | null = null;

  private constructor() {
    super(HyperliquidVaultsClient.API_URL);
    this.circuitBreaker = CircuitBreakerService.getInstance('vaults');
    this.rateLimiter = RateLimiterService.getInstance('vaults', {
      maxWeightPerMinute: HyperliquidVaultsClient.MAX_WEIGHT_PER_MINUTE,
      requestWeight: HyperliquidVaultsClient.REQUEST_WEIGHT
    });
  }

  public static getInstance(): HyperliquidVaultsClient {
    if (!HyperliquidVaultsClient.instance) {
      HyperliquidVaultsClient.instance = new HyperliquidVaultsClient();
    }
    return HyperliquidVaultsClient.instance;
  }

  /**
   * Supprime les doublons et filtre les vaults invalides.
   * @param includeClosed Quand true, conserve les vaults fermés (la vue
   *        opt-in `includeClosed`). Par défaut ils sont exclus, comportement
   *        historique attendu par toutes les agrégations TVL existantes.
   */
  private processVaults(vaults: VaultData[], includeClosed = false): VaultData[] {
    // Identifier d'abord tous les vaults parents
    const parentVaults = new Set<string>();
    const seen = new Set<string>();

    // Première passe : identifier les parents et dédupliquer
    const uniqueVaults = vaults.filter(vault => {
      const key = `${vault.summary.name}:${vault.summary.leader}:${vault.summary.vaultAddress}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);

      // Si c'est un parent, on l'ajoute à la liste des parents
      if (vault.summary.relationship?.type === 'parent') {
        parentVaults.add(vault.summary.vaultAddress);
      }
      return true;
    });

    // Deuxième passe : filtrer et calculer la TVL
    const filteredVaults = uniqueVaults.filter(vault => {
      const { isClosed, relationship, tvl } = vault.summary;

      // Exclure les vaults fermés (sauf en mode includeClosed)
      if (isClosed && !includeClosed) {
        return false;
      }

      // Si c'est un enfant, on l'exclut systématiquement
      if (relationship?.type === 'child') {
        return false;
      }

      // Calculer la TVL pour les vaults valides
      const tvlValue = parseFloat(tvl);
      if (!tvl || isNaN(tvlValue) || !isFinite(tvlValue) || tvlValue < 0) {
        return false;
      }

      return true;
    });

    logDeduplicator.info('Vaults processing completed', {
      originalCount: vaults.length,
      uniqueCount: uniqueVaults.length,
      filteredCount: filteredVaults.length,
      parentVaultsCount: parentVaults.size,
      includeClosed
    });

    return filteredVaults;
  }

  public startPolling(): void {
    if (this.pollingInterval) {
      logDeduplicator.warn('Vaults polling already started');
      return;
    }

    logDeduplicator.info('Starting vaults polling');
    this.pollingInterval = startGuardedInterval(
      'Vaults polling',
      () => this.updateVaultsList(),
      HyperliquidVaultsClient.UPDATE_INTERVAL
    );
  }

  public stopPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
      logDeduplicator.info('Vaults polling stopped');
    }
  }

  protected onHeaders(headers: Headers): void {
    const at = Date.parse(headers.get('last-modified') ?? '');
    this.fileAt = Number.isFinite(at) ? at : null;
  }

  /**
   * The compact copy of the same answer that the Vaults section (`/vaults/*`) reads, with its read time: 1.6 MB
   * instead of the 14 MB file. Never fails the poll.
   */
  private async storeDigest(rawVaults: VaultData[], readAt: number): Promise<void> {
    if (!vaultsEnabled()) return;
    try {
      const body = JSON.stringify(digestVaults(rawVaults));
      const hash = createHash('sha1').update(body).digest('hex').slice(0, 16);
      await redisService.setIfChanged(VAULTS_DIGEST_KEY, body);
      const meta: VaultsDigestMeta = { readAt, fileAt: this.fileAt, hash };
      await redisService.set(VAULTS_DIGEST_META_KEY, JSON.stringify(meta));
    } catch (error) {
      logDeduplicator.warn('Vaults section: the compact list could not be stored', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Récupère la liste des vaults depuis l'API
   */
  private async getVaultsListRaw(): Promise<VaultData[]> {
    return this.circuitBreaker.execute(() => 
      this.get<VaultData[]>('')
    );
  }

  /**
   * Récupère la liste des vaults depuis le cache ou l'API
   */
  public async getVaultsList(): Promise<VaultData[]> {
    try {
      const cachedData = await redisService.get(HyperliquidVaultsClient.FILTERED_CACHE_KEY);
      if (cachedData) {
        logDeduplicator.info('Retrieved vaults data from cache', {
          lastUpdate: this.lastUpdate
        });
        return JSON.parse(cachedData);
      }

      logDeduplicator.warn('No vaults data in cache, forcing update');
      await this.updateVaultsList();
      const freshData = await redisService.get(HyperliquidVaultsClient.FILTERED_CACHE_KEY);
      if (!freshData) {
        throw new Error('Failed to get vaults data after update');
      }
      return JSON.parse(freshData);
    } catch (error) {
      logDeduplicator.error('Error fetching vaults list:', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /**
   * Met à jour la liste des vaults dans le cache
   */
  private async updateVaultsList(): Promise<VaultData[]> {
    try {
      const rawVaults = await this.getVaultsListRaw();

      // Traiter et filtrer les vaults : open-only (défaut) + variante avec closed
      const vaults = this.processVaults(rawVaults);
      const vaultsWithClosed = this.processVaults(rawVaults, true);

      // Sauvegarder les deux listes
      await Promise.all([
        redisService.setIfChanged(
          HyperliquidVaultsClient.FILTERED_CACHE_KEY,
          JSON.stringify(vaults)
        ),
        redisService.setIfChanged(
          HyperliquidVaultsClient.ALL_CACHE_KEY,
          JSON.stringify(vaultsWithClosed)
        )
      ]);

      // Notifier les mises à jour
      const now = Date.now();
      await this.storeDigest(rawVaults, now);
      await redisService.publish(HyperliquidVaultsClient.UPDATE_CHANNEL, JSON.stringify({
        type: 'DATA_UPDATED',
        timestamp: now
      }));

      this.lastUpdate = now;

      logDeduplicator.info('Vaults list updated', {
        count: vaults.length,
        countWithClosed: vaultsWithClosed.length
      });

      return vaults;
    } catch (error) {
      logDeduplicator.error('Failed to update vaults list:', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  public checkRateLimit(ip: string): boolean {
    return this.rateLimiter.checkRateLimit(ip);
  }

  public static getRequestWeight(): number {
    return HyperliquidVaultsClient.REQUEST_WEIGHT;
  }
} 