import { HypurrscanFeedsClient } from '../../clients/hypurrscan/feeds.client';
import {
  HYPURRSCAN_CACHE_KEYS,
  HYPURRSCAN_LAST_COPY_KEEP_S,
  HYPURRSCAN_TTL,
} from '../../constants/hypurrscan.cache';
import { cacheService, type CacheRead, type GetOrSetOptions } from '../../core/cache.service';
import {
  HypurrscanDeploy,
  HypurrscanGlobalAliases,
  HypurrscanPastAuctionPerp,
} from '../../types/hypurrscanFeeds.types';
import { logDeduplicator } from '../../utils/logDeduplicator';

/** The feed can't be read from Hypurrscan and no copy is kept: the routes answer 503. */
export class HypurrscanFeedUnavailableError extends Error {
  constructor(public readonly feed: string) {
    super(`Hypurrscan ${feed} unavailable`);
    this.name = 'HypurrscanFeedUnavailableError';
  }
}

/**
 * Hypurrscan's pastAuctionsPerp, deploys and globalAliases for the browser,
 * which used to poll them directly (uncompressed, ~125 KB, 18 KB and 29 KB per
 * poll per tab). Each feed is one shared cache entry read on demand (no
 * poller): Hypurrscan is asked at most once per TTL whatever the traffic, the
 * last copy (a day) is served while a key refreshes in the background and
 * when Hypurrscan fails, and an answer of the wrong shape is never stored.
 * The copy is stored whatever its size (the opted-in keep skips
 * CACHE_LAST_COPY_MAX_CHARS); the feeds are 17 to 116 KB serialized anyway.
 */
export class HypurrscanFeedsService {
  private static instance: HypurrscanFeedsService;

  private readonly client = HypurrscanFeedsClient.getInstance();

  private constructor() {}

  public static getInstance(): HypurrscanFeedsService {
    if (!HypurrscanFeedsService.instance) {
      HypurrscanFeedsService.instance = new HypurrscanFeedsService();
    }
    return HypurrscanFeedsService.instance;
  }

  public getPastAuctionsPerp(): Promise<HypurrscanPastAuctionPerp[]> {
    return this.read('pastAuctionsPerp', HYPURRSCAN_CACHE_KEYS.pastAuctionsPerp, HYPURRSCAN_TTL.pastAuctionsPerp, () =>
      this.client.getPastAuctionsPerp()
    );
  }

  /**
   * The same feed and the same shared copy, for a background reader that needs to know how old what it got is.
   * A miss waits for the fetch (no copy is served while it runs), so `stale` is true only when the fetch failed
   * and an older copy stands in: the reader then keeps the data it already has instead of stamping an old copy
   * with the current time.
   */
  public getPastAuctionsPerpFresh(): Promise<CacheRead<HypurrscanPastAuctionPerp[]>> {
    return this.readWithMeta(
      'pastAuctionsPerp',
      HYPURRSCAN_CACHE_KEYS.pastAuctionsPerp,
      HYPURRSCAN_TTL.pastAuctionsPerp,
      () => this.client.getPastAuctionsPerp(),
      { staleWhileRevalidate: false }
    );
  }

  public getDeploys(): Promise<HypurrscanDeploy[]> {
    return this.read('deploys', HYPURRSCAN_CACHE_KEYS.deploys, HYPURRSCAN_TTL.deploys, () =>
      this.client.getDeploys()
    );
  }

  /**
   * The copy of the deploy actions the feed's readers keep (a day), with the time it was fetched; null when none is
   * held. It never asks Hypurrscan: for an answer that a request must not turn into an upstream call.
   */
  public getHeldDeploys(): Promise<{ data: HypurrscanDeploy[]; readAt: number } | null> {
    return cacheService.peekLastCopy<HypurrscanDeploy[]>(HYPURRSCAN_CACHE_KEYS.deploys);
  }

  public getGlobalAliases(): Promise<HypurrscanGlobalAliases> {
    return this.read('globalAliases', HYPURRSCAN_CACHE_KEYS.globalAliases, HYPURRSCAN_TTL.globalAliases, () =>
      this.client.getGlobalAliases()
    );
  }

  private async read<T>(feed: string, key: string, ttlS: number, fetchFn: () => Promise<T>): Promise<T> {
    return (await this.readWithMeta(feed, key, ttlS, fetchFn, { refreshInBackground: true })).data;
  }

  private async readWithMeta<T>(feed: string, key: string, ttlS: number, fetchFn: () => Promise<T>, options: GetOrSetOptions): Promise<CacheRead<T>> {
    try {
      return await cacheService.getOrSetWithMeta(key, fetchFn, ttlS, { lastCopyKeepS: HYPURRSCAN_LAST_COPY_KEEP_S, ...options });
    } catch (error) {
      logDeduplicator.warn('Hypurrscan feed unavailable, nothing cached', {
        feed,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new HypurrscanFeedUnavailableError(feed);
    }
  }
}
