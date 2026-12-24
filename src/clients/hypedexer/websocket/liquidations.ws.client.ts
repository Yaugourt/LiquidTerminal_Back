import { BaseWebSocketService } from '../../../core/base.websocket.service';
import { logDeduplicator } from '../../../utils/logDeduplicator';
import {
  HypeDexerWSMessage,
  HypeDexerWSEvent,
  HypeDexerWSLiquidation,
  HypeDexerWSLiquidationEvent,
  HypeDexerWSPingEvent,
  WSConnectionState,
} from '../../../types/websocket.types';
import { Liquidation } from '../../../types/liquidations.types';
import { repairLiquidation } from '../../../utils/liquidation-time';

/**
 * Callback type for liquidation events
 */
export type LiquidationCallback = (liquidations: Liquidation[]) => void;

/**
 * HypeDexer WebSocket Client for Liquidations
 * 
 * Connects to wss://api.hypedexer.com/ws and subscribes to liquidation events.
 * Follows singleton pattern like other clients in the architecture.
 * 
 * Features:
 * - Automatic reconnection with exponential backoff
 * - Normalizes HypeDexer data format to internal format
 * - Heartbeat/ping-pong for connection health
 */
export class HypeDexerLiquidationsWSClient extends BaseWebSocketService {
  private static instance: HypeDexerLiquidationsWSClient;

  // Configuration
  private static readonly WS_URL = process.env.HYPEDEXER_WS_URL || 'wss://api.hypedexer.com/ws';
  private static readonly API_KEY = process.env.HL_INDEXER_API_KEY || '';

  // Subscription state
  private isSubscribed = false;
  private subscriptionFilters: { user?: string; amount_dollars?: number } = {};

  // Callbacks for liquidation events
  private liquidationCallbacks: Set<LiquidationCallback> = new Set();

  private constructor() {
    super(
      {
        url: HypeDexerLiquidationsWSClient.WS_URL,
        headers: {
          'X-API-Key': HypeDexerLiquidationsWSClient.API_KEY,
        },
        reconnect: true,
        reconnectInterval: 5000,
        reconnectMaxInterval: 60000,
        // 0 = infinite reconnect attempts; exponential backoff capped at reconnectMaxInterval (60s).
        reconnectMaxAttempts: 0,
        pingInterval: 30000,
        pingTimeout: 10000,
      },
      {
        onStateChange: (state: WSConnectionState) => this.handleStateChange(state),
        onReconnect: (attempt: number) => {
          // Emit one degraded-signal error log when consecutive failures cross 10.
          if (attempt === 10) {
            logDeduplicator.error('HypeDexerLiquidationsWSClient: degraded — 10 consecutive reconnect attempts; continuing with exponential backoff');
          }
        },
      }
    );

    if (!HypeDexerLiquidationsWSClient.API_KEY) {
      logDeduplicator.warn('HypeDexerLiquidationsWSClient: No HL_INDEXER_API_KEY set - Hypedexer may reject the connection');
    }
    logDeduplicator.info('HypeDexerLiquidationsWSClient: Initialized', {
      url: HypeDexerLiquidationsWSClient.WS_URL,
      hasApiKey: !!HypeDexerLiquidationsWSClient.API_KEY,
    });
  }

  /**
   * Get singleton instance
   */
  public static getInstance(): HypeDexerLiquidationsWSClient {
    if (!HypeDexerLiquidationsWSClient.instance) {
      HypeDexerLiquidationsWSClient.instance = new HypeDexerLiquidationsWSClient();
    }
    return HypeDexerLiquidationsWSClient.instance;
  }

  /**
   * Start the WebSocket connection and subscribe to liquidations
   * Called by ClientInitializerService
   */
  public start(filters?: { user?: string; amount_dollars?: number }): void {
    this.subscriptionFilters = filters || {};
    this.connect();
  }

  /**
   * Stop the WebSocket connection
   */
  public stop(): void {
    this.unsubscribe();
    this.disconnect();
    this.liquidationCallbacks.clear();
  }

  /**
   * Register a callback for liquidation events
   */
  public onLiquidation(callback: LiquidationCallback): () => void {
    this.liquidationCallbacks.add(callback);

    // Return unsubscribe function
    return () => {
      this.liquidationCallbacks.delete(callback);
    };
  }

  /**
   * Subscribe to liquidation events
   */
  public subscribe(filters?: { user?: string; amount_dollars?: number }): void {
    if (filters) {
      this.subscriptionFilters = filters;
    }

    const message: HypeDexerWSMessage = {
      method: 'subscribe',
      subscription: {
        type: 'liquidations',
        ...this.subscriptionFilters,
      },
    };

    const sent = this.send(message);
    if (sent) {
      logDeduplicator.info('HypeDexerLiquidationsWSClient: Subscription sent', {
        filters: this.subscriptionFilters,
      });
    }
  }

  /**
   * Unsubscribe from liquidation events
   */
  public unsubscribe(): void {
    if (!this.isSubscribed) return;

    const message: HypeDexerWSMessage = {
      method: 'unsubscribe',
      subscription: {
        type: 'liquidations',
      },
    };

    this.send(message);
    this.isSubscribed = false;

    logDeduplicator.info('HypeDexerLiquidationsWSClient: Unsubscribed');
  }

  /**
   * Get connection statistics
   */
  public getStats(): {
    state: WSConnectionState;
    isSubscribed: boolean;
    callbackCount: number;
    filters: { user?: string; amount_dollars?: number };
  } {
    return {
      state: this.getState(),
      isSubscribed: this.isSubscribed,
      callbackCount: this.liquidationCallbacks.size,
      filters: this.subscriptionFilters,
    };
  }

  // ============================================================================
  // PROTECTED METHODS - Override from BaseWebSocketService
  // ============================================================================

  /**
   * Called when connection is established
   */
  protected onOpen(): void {
    logDeduplicator.info('HypeDexerLiquidationsWSClient: Connection opened');

    // Subscribe to liquidations
    this.subscribe();
  }

  /**
   * Called when a message is received
   */
  protected onMessage(data: unknown): void {
    // Defensive guard: base service should already filter non-object payloads,
    // but Hypedexer occasionally emits non-JSON / malformed frames (known upstream bug).
    if (typeof data !== 'object' || data === null) {
      logDeduplicator.warn('HypeDexerLiquidationsWSClient: non-object ws message dropped', {
        type: typeof data,
      });
      return;
    }

    try {
      const event = data as HypeDexerWSEvent;

      // The subscription ack has no `type`, only `channel`, so it has to be
      // matched here or it falls through to "Unknown event type" and
      // `isSubscribed` stays false forever (which also made unsubscribe() a
      // no-op, since it early-returns on that flag).
      if ('channel' in event) {
        if (event.channel === 'subscriptionResponse') {
          this.isSubscribed = true;
          logDeduplicator.info('HypeDexerLiquidationsWSClient: Subscription acknowledged', {
            subscription: event.data?.subscription?.type,
          });
        }
        return;
      }

      switch (event.type) {
        case 'liquidation':
          this.handleLiquidationEvent(event as HypeDexerWSLiquidationEvent);
          break;

        case 'subscription_confirmed':
        case 'subscription_added':
          this.isSubscribed = true;
          logDeduplicator.info('HypeDexerLiquidationsWSClient: Subscription confirmed', {
            type: (event as { type?: string }).type,
          });
          break;

        case 'error':
          logDeduplicator.error('HypeDexerLiquidationsWSClient: Server error', {
            message: (event as { message?: string }).message,
            code: (event as { code?: string }).code,
          });
          break;

        case 'welcome':
        case 'connected':
          // Greeting frames sent right after the handshake. `connected` is the
          // one actually observed in production; it used to be logged as an
          // "Unknown event type" on every reconnect, which is misleading in a
          // client whose whole failure mode is a rejected subscription.
          logDeduplicator.info('HypeDexerLiquidationsWSClient: Greeting received', {
            type: (event as { type?: string }).type,
          });
          break;

        case 'ping':
          // Heartbeat: HypeDexer expects pong within 60s or closes connection
          this.send({
            type: 'pong',
            ts: (event as HypeDexerWSPingEvent).ts ?? Date.now(),
          });
          break;

        default:
          logDeduplicator.warn('HypeDexerLiquidationsWSClient: Unknown event type', {
            type: (event as { type?: string }).type,
          });
      }
    } catch (error) {
      logDeduplicator.error('HypeDexerLiquidationsWSClient: Message handling error', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ============================================================================
  // PRIVATE METHODS
  // ============================================================================

  /**
   * Handle liquidation event from HypeDexer
   */
  private handleLiquidationEvent(event: HypeDexerWSLiquidationEvent): void {
    const { count, data } = event;

    if (!data || data.length === 0) {
      return;
    }

    logDeduplicator.debug('HypeDexerLiquidationsWSClient: Received liquidations', {
      count,
      actualCount: data.length,
    });

    // Normalize liquidations to internal format
    const normalizedLiquidations = data.map((liq) => this.normalizeLiquidation(liq));

    // Notify all callbacks
    for (const callback of this.liquidationCallbacks) {
      try {
        callback(normalizedLiquidations);
      } catch (error) {
        logDeduplicator.error('HypeDexerLiquidationsWSClient: Callback error', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Normalize HypeDexer liquidation format to internal format
   * - Converts liq_dir from lowercase to PascalCase
   * - Repairs a multiplied time_ms and mark_px from the ISO time (repairLiquidation)
   * - Ensures consistent field naming
   */
  private normalizeLiquidation(received: HypeDexerWSLiquidation): Liquidation {
    const raw = repairLiquidation(received);
    return {
      tid: raw.tid,
      time: raw.time,
      time_ms: raw.time_ms,
      coin: raw.coin,
      hash: raw.hash,
      liquidated_user: raw.liquidated_user,
      size_total: raw.size_total,
      notional_total: raw.notional_total,
      fill_px_vwap: raw.fill_px_vwap,
      mark_px: raw.mark_px,
      method: raw.method,
      fee_total_liquidated: raw.fee_total_liquidated,
      liquidators: raw.liquidators,
      liquidator_count: raw.liquidator_count,
      // Normalize liq_dir to PascalCase (case-insensitive). Keep null when the
      // source has no direction instead of fabricating 'Short' (that inflated
      // the short count and misreported directionless liquidations).
      liq_dir: String(raw.liq_dir).toLowerCase() === 'long' ? 'Long'
             : String(raw.liq_dir).toLowerCase() === 'short' ? 'Short'
             : null,
    };
  }

  /**
   * Handle connection state changes
   */
  private handleStateChange(state: WSConnectionState): void {
    logDeduplicator.info('HypeDexerLiquidationsWSClient: State changed', { state });
  }
}
