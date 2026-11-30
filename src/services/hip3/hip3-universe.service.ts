import { HypeDexerHip3Client } from '../../clients/hypedexer/rest/hip3/hip3.client';
import { HyperliquidAllDexsCtxWSClient } from '../../clients/hyperliquid/websocket/all-dexs-ctx.ws.client';
import { redisService } from '../../core/redis.service';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { perpMetasSnapshot } from '../perp/perp-metas';
import {
  assembleUniverse,
  compareSources,
  hip3Dexes,
  Hip3Comparison,
  Hip3DexMeta,
  Hip3Read,
  Hip3UniverseMarket,
  KeptReference,
  PerpMetas,
  planCredits,
  planReads,
  snapshotRows,
  toReference,
} from './hip3-universe.core';

export interface Hip3UniverseSnapshot {
  /** When the last tour of the data API ended (epoch ms); null before the first one. */
  readAt: number | null;
  /** When Hyperliquid's last frame arrived (epoch ms); null before the first one. */
  liveAt: number | null;
  /** Every HIP-3 market of `allPerpMetas`, in its order. */
  markets: Hip3UniverseMarket[];
  /** One line per DEX: how a tour reads it. */
  dexes: Array<{ dex: string; markets: number; live: number; read: 'dex' | 'coins' | 'none' }>;
  /** The two sources next to each other at the last tour; null before the first one with both. */
  comparison: Hip3Comparison | null;
}

/** A tour of the data API this often: its values are the reference. */
export const HIP3_READ_EVERY_MS = 60_000;
/** How often the loop looks at what is due (a tour, a new frame to publish). */
export const HIP3_TICK_MS = 5_000;
/** A provider row read longer ago than this is no longer served as the reference. */
export const HIP3_REFERENCE_MAX_AGE_MS = 10 * 60_000;
/** A frame older than this (three were missed) is not compared with a tour. */
export const HIP3_LIVE_MAX_AGE_MS = 100_000;
/** A tour another instance ended less than this ago is taken instead of made again. */
export const HIP3_ADOPT_WITHIN_MS = 45_000;
export const HIP3_UNIVERSE_KEY = 'hip3:universe';
/** The key outlives the reference by a little: a restart inside the window starts from it. */
const KEY_TTL_S = 15 * 60;

/**
 * `HIP3_UNIVERSE_ENABLED=false` switches the read off: no provider call, no
 * socket, and the route answers 503. Any other value (or none) turns it on.
 */
export function isHip3UniverseEnabled(): boolean {
  return process.env.HIP3_UNIVERSE_ENABLED !== 'false';
}

/**
 * The HIP-3 universe: one row per HIP-3 market, kept for every reader.
 *
 * - The data API is the reference. Every 60 s a tour reads `/hip3/snapshots`
 *   for the DEX that have a live market (about 31 credits a tour, 44,640 a
 *   day, measured 2026-11-26): fees, trades, cumulative figures and the halt
 *   flag exist nowhere else.
 * - Between two tours, Hyperliquid's `allDexsAssetCtxs` frames (one about
 *   every 30 s, no weight, no credit) bring price, funding, open interest,
 *   24 h volume and yesterday's price. Each row carries both, with their
 *   times: a tour replaces what the reference said, a frame what is live.
 * - At each tour the two are compared (open interest in dollars and 24 h
 *   volume, summed) and a gap over 1 % is logged.
 *
 * No request ever starts a provider call: readers get the last copy. With
 * several instances, one tour a minute is made for all of them (the copy in
 * Redis says when the last one ended).
 */
export class Hip3UniverseService {
  private static instance: Hip3UniverseService;

  private readonly provider = HypeDexerHip3Client.getInstance();
  private readonly stream = HyperliquidAllDexsCtxWSClient.getInstance();

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private dexes: Hip3DexMeta[] = [];
  private kept: Map<string, KeptReference> = new Map();
  private snapshot: Hip3UniverseSnapshot | null = null;
  private comparison: Hip3Comparison | null = null;
  private lastTourAt: number | null = null;
  private lastTourAttemptAt = 0;
  private publishedLiveAt: number | null = null;

  public static getInstance(): Hip3UniverseService {
    if (!Hip3UniverseService.instance) Hip3UniverseService.instance = new Hip3UniverseService();
    return Hip3UniverseService.instance;
  }

  public startPolling(): void {
    if (!isHip3UniverseEnabled()) {
      logDeduplicator.info('HIP-3 universe read disabled (HIP3_UNIVERSE_ENABLED=false)');
      return;
    }
    if (this.timer) return;
    this.stream.start();
    void this.tick();
    this.timer = setInterval(() => void this.tick(), HIP3_TICK_MS);
    this.timer.unref?.();
    logDeduplicator.info('HIP-3 universe read started', { everyS: HIP3_READ_EVERY_MS / 1000 });
  }

  public stopPolling(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.stream.stop();
  }

  /**
   * The last copy: this process's, or the one in Redis when this process has
   * none (just started, or the read runs in another one). Null when there is
   * none, or when it holds neither a reference nor a live value.
   */
  public async getUniverse(): Promise<Hip3UniverseSnapshot | null> {
    if (this.snapshot) return this.snapshot;
    const stored = await this.loadStored();
    return stored && (stored.readAt !== null || stored.liveAt !== null) ? stored : null;
  }

  /** One pass of the loop. Public for the tests; never throws. */
  public async tick(now: number = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (now - this.lastTourAttemptAt >= HIP3_READ_EVERY_MS) {
        // Counted from the attempt: a failing provider is asked once a minute, not every 5 s.
        this.lastTourAttemptAt = now;
        await this.tour(now);
      } else if ((this.stream.getLatest()?.at ?? null) !== this.publishedLiveAt) {
        await this.publish(now);
      }
    } catch (error) {
      logDeduplicator.error('HIP-3 universe: pass failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.running = false;
    }
  }

  /** One tour: the metas, then the provider (or another instance's tour), then the comparison. */
  private async tour(now: number): Promise<void> {
    const metas = (await perpMetasSnapshot.get()) as PerpMetas | null;
    if (metas) this.dexes = hip3Dexes(metas);
    if (this.dexes.length === 0) {
      logDeduplicator.warn('HIP-3 universe: no HIP-3 DEX known yet (allPerpMetas unavailable), tour skipped');
      return;
    }

    if (await this.adoptStored(now)) return;

    const reads = planReads(this.dexes);
    const results = await Promise.all(reads.map((read) => this.readOne(read)));
    const readAt = Date.now();
    let rows = 0;
    let failed = 0;
    results.forEach((result) => {
      if (result === null) {
        failed++;
        return;
      }
      for (const row of result) {
        if (typeof row.coin !== 'string') continue;
        this.kept.set(row.coin, { reference: toReference(row, readAt), isHalted: row.is_halted === true });
        rows++;
      }
    });
    if (reads.length > 0 && failed === reads.length) {
      logDeduplicator.error('HIP-3 universe: every provider read of the tour failed, the last reference is kept', {
        reads: reads.length,
      });
      await this.publish(readAt);
      return;
    }
    if (failed > 0) {
      logDeduplicator.warn('HIP-3 universe: some provider reads of the tour failed, their DEX keep the last reference', {
        failed,
        reads: reads.length,
      });
    }

    this.lastTourAt = readAt;
    this.forgetGoneMarkets();
    await this.publish(readAt, true);
    logDeduplicator.info('HIP-3 universe: tour done', {
      reads: reads.length,
      rows,
      plannedCredits: planCredits(this.dexes),
      ms: readAt - now,
    });
  }

  private async readOne(read: Hip3Read): Promise<ReturnType<typeof snapshotRows> | null> {
    try {
      const payload = await this.provider.getSnapshots(read.by === 'dex' ? { dex_id: read.dex } : { coin: read.coin });
      return snapshotRows(payload);
    } catch (error) {
      logDeduplicator.warn('HIP-3 universe: provider read failed', {
        dex: read.dex,
        ...(read.by === 'coin' ? { coin: read.coin } : {}),
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Another instance (or this process before a restart) ended a tour less than
   * 45 s ago: its references are taken and no provider call is made.
   */
  private async adoptStored(now: number): Promise<boolean> {
    const stored = await this.loadStored();
    if (!stored || stored.readAt === null) return false;
    if (this.lastTourAt !== null && stored.readAt <= this.lastTourAt) return false;
    if (now - stored.readAt > HIP3_ADOPT_WITHIN_MS) {
      // Too old to stand for this tour, still better than nothing while the provider is asked.
      if (this.kept.size === 0) this.keepFrom(stored);
      return false;
    }
    this.keepFrom(stored);
    this.lastTourAt = stored.readAt;
    this.comparison = stored.comparison;
    await this.publish(now);
    return true;
  }

  private keepFrom(stored: Hip3UniverseSnapshot): void {
    for (const market of stored.markets) {
      if (market.reference) this.kept.set(market.coin, { reference: market.reference, isHalted: market.isHalted });
    }
  }

  /** A market that left `allPerpMetas` leaves the map too. */
  private forgetGoneMarkets(): void {
    const known = new Set<string>();
    for (const dex of this.dexes) for (const market of dex.markets) known.add(market.coin);
    for (const coin of this.kept.keys()) if (!known.has(coin)) this.kept.delete(coin);
  }

  /** Builds the copy from what is held and writes it. `compare`: a tour just ended. */
  private async publish(now: number, compare = false): Promise<void> {
    const frame = this.stream.getLatest();
    const markets = assembleUniverse(this.dexes, this.kept, frame?.byDex ?? null, now, HIP3_REFERENCE_MAX_AGE_MS);

    if (compare && frame && now - frame.at <= HIP3_LIVE_MAX_AGE_MS) {
      this.comparison = compareSources(markets, now);
      if (this.comparison.over.length > 0) {
        logDeduplicator.warn('HIP-3 universe: the data API and Hyperliquid are more than 1 % apart', {
          markets: this.comparison.markets,
          over: this.comparison.over.slice(0, 8),
        });
      }
    }

    const reads = new Map<string, 'dex' | 'coins'>();
    for (const read of planReads(this.dexes)) reads.set(read.dex, read.by === 'dex' ? 'dex' : 'coins');
    this.snapshot = {
      readAt: this.lastTourAt,
      liveAt: frame?.at ?? null,
      markets,
      dexes: this.dexes.map((dex) => ({
        dex: dex.dex,
        markets: dex.markets.length,
        live: dex.live,
        read: reads.get(dex.dex) ?? 'none',
      })),
      comparison: this.comparison,
    };
    this.publishedLiveAt = frame?.at ?? null;

    try {
      await redisService.set(HIP3_UNIVERSE_KEY, JSON.stringify(this.snapshot), KEY_TTL_S);
    } catch (error) {
      logDeduplicator.warn('HIP-3 universe: the copy could not be written to Redis', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async loadStored(): Promise<Hip3UniverseSnapshot | null> {
    try {
      const raw = await redisService.get(HIP3_UNIVERSE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Hip3UniverseSnapshot;
      return Array.isArray(parsed?.markets) ? parsed : null;
    } catch (error) {
      logDeduplicator.warn('HIP-3 universe: the copy in Redis could not be read', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}
