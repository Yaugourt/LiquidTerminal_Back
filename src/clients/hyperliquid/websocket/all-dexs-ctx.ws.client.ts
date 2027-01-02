import { BaseWebSocketService } from '../../../core/base.websocket.service';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import { WSConnectionState } from '../../../types/websocket.types';

/** One market's context as Hyperliquid sends it (numbers as strings, null when it has none; `impactPxs` is a list of two). */
export type RawAssetCtx = Record<string, string | readonly string[] | null | undefined>;

/** The latest frame: every DEX's contexts, in the order of `allPerpMetas`, and when it arrived here. */
export interface AllDexsCtxFrame {
  /** DEX name -> contexts in universe order. The native perps are the DEX `''`. */
  byDex: ReadonlyMap<string, readonly RawAssetCtx[]>;
  at: number;
}

interface AllDexsFrame {
  channel?: string;
  data?: { ctxs?: unknown };
}

/**
 * Hyperliquid's public `allDexsAssetCtxs` stream: one subscription, no weight,
 * and every perp context of every DEX (native and HIP-3) in one frame about
 * every 30 s (measured 2026-11-30: 5 frames in 100 s, 127 KB each, 574
 * contexts over 11 DEX). Contexts carry no name: they come in the order of
 * each DEX's universe in `allPerpMetas`.
 *
 * Only the latest frame is kept. One subscription instead of one
 * `activeAssetCtx` per HIP-3 market: the 1,000 subscriptions an IP may hold
 * are already more than half used by the spot and perp streams, and twice
 * that during a deploy.
 */
export class HyperliquidAllDexsCtxWSClient extends BaseWebSocketService {
  private static instance: HyperliquidAllDexsCtxWSClient;

  private static readonly WS_URL =
    process.env.HYPERLIQUID_WS_URL || 'wss://api.hyperliquid.xyz/ws';

  /**
   * A frame is 127 KB today and grows with every listing: the base class
   * drops anything over 100 KB by default.
   */
  public static readonly MAX_FRAME_BYTES = 4 * 1024 * 1024;

  private latest: AllDexsCtxFrame | null = null;
  private wanted = false;

  private constructor() {
    super(
      {
        url: HyperliquidAllDexsCtxWSClient.WS_URL,
        reconnect: true,
        reconnectInterval: 3000,
        reconnectMaxInterval: 60000,
        reconnectMaxAttempts: 0,
        pingInterval: 30000,
        pingTimeout: 10000,
        maxBufferSize: HyperliquidAllDexsCtxWSClient.MAX_FRAME_BYTES,
      },
      {
        onStateChange: (state: WSConnectionState) =>
          logDeduplicator.info('HyperliquidAllDexsCtxWSClient: state', { state }),
      }
    );
  }

  public static getInstance(): HyperliquidAllDexsCtxWSClient {
    if (!HyperliquidAllDexsCtxWSClient.instance) {
      HyperliquidAllDexsCtxWSClient.instance = new HyperliquidAllDexsCtxWSClient();
    }
    return HyperliquidAllDexsCtxWSClient.instance;
  }

  public start(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.connect();
  }

  public stop(): void {
    this.wanted = false;
    this.latest = null;
    this.disconnect();
  }

  /** The latest frame, or null before the first one (and after a stop). */
  public getLatest(): AllDexsCtxFrame | null {
    return this.latest;
  }

  protected onOpen(): void {
    this.send({ method: 'subscribe', subscription: { type: 'allDexsAssetCtxs' } });
  }

  protected onMessage(data: unknown): void {
    const frame = data as AllDexsFrame;
    if (frame.channel !== 'allDexsAssetCtxs') return;
    const ctxs = frame.data?.ctxs;
    if (!Array.isArray(ctxs)) return;

    const byDex = new Map<string, readonly RawAssetCtx[]>();
    for (const entry of ctxs) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) continue;
      byDex.set(entry[0], entry[1] as RawAssetCtx[]);
    }
    if (byDex.size === 0) return;
    this.latest = { byDex, at: Date.now() };
  }
}
