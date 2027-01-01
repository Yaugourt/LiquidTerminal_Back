import { HypeDexerHip3Client } from '../../clients/hypedexer/rest/hip3/hip3.client';
import { buildHypedexerCacheKey } from '../../clients/hypedexer/rest/shared/hypedexer-cache.helper';
import { cacheService, SHARED_LAST_COPY_KEEP_S } from '../../core/cache.service';
import { HYPEDEXER_CACHE_KEYS, HYPEDEXER_TTL, HYPEDEXER_USER_CACHE_KEY } from '../../constants/hypedexer.cache';
import { maskGossipWinners } from '../priorityFees/priorityFees.winner';

/**
 * Passthrough to HypeDexer /hip3/* with Redis cache on global (param-free) endpoints.
 */
export class IndexerHip3Service {
  private static instance: IndexerHip3Service;
  private readonly client = HypeDexerHip3Client.getInstance();

  public static getInstance(): IndexerHip3Service {
    if (!IndexerHip3Service.instance) {
      IndexerHip3Service.instance = new IndexerHip3Service();
    }
    return IndexerHip3Service.instance;
  }

  public getAssets(p: Parameters<HypeDexerHip3Client['getAssets']>[0]): Promise<unknown> {
    return this.client.getAssets(p);
  }

  public getAssetByTicker(ticker: string): Promise<unknown> {
    return this.client.getAssetByTicker(ticker);
  }

  public getDexs(p: Parameters<HypeDexerHip3Client['getDexs']>[0]): Promise<unknown> {
    return this.client.getDexs(p);
  }

  public getDexById(id: string): Promise<unknown> {
    return this.client.getDexById(id);
  }

  public getOverview(): Promise<unknown> {
    return cacheService.getOrSet<unknown>(
      HYPEDEXER_CACHE_KEYS.hip3Overview,
      () => this.client.getOverview(),
      HYPEDEXER_TTL.liveRolling,
      // Fixed name: the last copy is kept an hour, so an outage still shows the last figures.
      { lastCopyKeepS: SHARED_LAST_COPY_KEEP_S }
    );
  }

  /** The gossip auctions name their winners by IP address: no whole one leaves the server. */
  public async getPriorityFeesGossipStatus(): Promise<unknown> {
    return maskGossipWinners(await this.client.getPriorityFeesGossipStatus());
  }

  public async getPriorityFeesGossipHistory(
    p: Parameters<HypeDexerHip3Client['getPriorityFeesGossipHistory']>[0]
  ): Promise<unknown> {
    return maskGossipWinners(await this.client.getPriorityFeesGossipHistory(p));
  }

  public getAuctions(p: Parameters<HypeDexerHip3Client['getAuctions']>[0]): Promise<unknown> {
    return this.client.getAuctions(p);
  }

  public getAuctionCurrent(): Promise<unknown> {
    return cacheService.getOrSet<unknown>(
      HYPEDEXER_CACHE_KEYS.hip3AuctionCurrent,
      () => this.client.getAuctionCurrent(),
      HYPEDEXER_TTL.globalRolling,
      { lastCopyKeepS: SHARED_LAST_COPY_KEEP_S }
    );
  }

  public getAuctionsHistory(p: Parameters<HypeDexerHip3Client['getAuctionsHistory']>[0]): Promise<unknown> {
    return this.client.getAuctionsHistory(p);
  }

  /** A market's tape, polled every 10 s by each open asset page: shared. */
  public getFills(p: Parameters<HypeDexerHip3Client['getFills']>[0]): Promise<unknown> {
    return cacheService.getOrSet(
      buildHypedexerCacheKey('hip3', 'fills', { ...p }),
      () => this.client.getFills(p),
      HYPEDEXER_TTL.hip3Fills
    );
  }

  /** Shared per order, DEX and size. */
  public getLeaderboard(p: Parameters<HypeDexerHip3Client['getLeaderboard']>[0]): Promise<unknown> {
    return cacheService.getOrSet(
      buildHypedexerCacheKey('hip3', 'leaderboard', { ...p }),
      () => this.client.getLeaderboard(p),
      HYPEDEXER_TTL.hip3Leaderboard
    );
  }

  public getOhlcv(p: Parameters<HypeDexerHip3Client['getOhlcv']>[0]): Promise<unknown> {
    return this.client.getOhlcv(p);
  }

  public getOracleStats(p: Parameters<HypeDexerHip3Client['getOracleStats']>[0]): Promise<unknown> {
    return this.client.getOracleStats(p);
  }

  public getSnapshots(p: Parameters<HypeDexerHip3Client['getSnapshots']>[0]): Promise<unknown> {
    return cacheService.getOrSet(
      buildHypedexerCacheKey('hip3', 'snapshots', { ...p }),
      () => this.client.getSnapshots(p),
      HYPEDEXER_TTL.hip3Snapshots
    );
  }

  public getStatsTraders(p: Parameters<HypeDexerHip3Client['getStatsTraders']>[0]): Promise<unknown> {
    return cacheService.getOrSet(
      buildHypedexerCacheKey('hip3', 'stats-traders', { ...p }),
      () => this.client.getStatsTraders(p),
      HYPEDEXER_TTL.hip3StatsTraders
    );
  }

  /** Shared per param set, live (15 s): every visitor of the HIP-3 page asks the same ones. */
  public getTopMovers(p: Parameters<HypeDexerHip3Client['getTopMovers']>[0]): Promise<unknown> {
    return cacheService.getOrSet<unknown>(
      buildHypedexerCacheKey('hip3', 'top-movers', { ...p }),
      () => this.client.getTopMovers(p),
      HYPEDEXER_TTL.liveRolling
    );
  }

  public getUserCoins(address: string, p: Parameters<HypeDexerHip3Client['getUserCoins']>[1]): Promise<unknown> {
    // No date params in getUserCoins — always cache
    return cacheService.getOrSet(
      HYPEDEXER_USER_CACHE_KEY.hip3Coins(address, p),
      () => this.client.getUserCoins(address, p),
      HYPEDEXER_TTL.userAddress
    );
  }

  public getUserFills(address: string, p: Parameters<HypeDexerHip3Client['getUserFills']>[1]): Promise<unknown> {
    if (p?.start || p?.end) {
      return this.client.getUserFills(address, p);
    }
    return cacheService.getOrSet(
      HYPEDEXER_USER_CACHE_KEY.hip3Fills(address, p),
      () => this.client.getUserFills(address, p),
      HYPEDEXER_TTL.userFills
    );
  }

  public getUserOverview(address: string): Promise<unknown> {
    return cacheService.getOrSet(
      HYPEDEXER_USER_CACHE_KEY.hip3Overview(address),
      () => this.client.getUserOverview(address),
      HYPEDEXER_TTL.userAddress
    );
  }
}
