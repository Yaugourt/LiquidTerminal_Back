import { WebSocketServer, WebSocket } from 'ws';
import { Server as HTTPServer, IncomingMessage } from 'http';
import { randomUUID } from 'crypto';
import { logDeduplicator } from '../utils/logDeduplicator';
import { matchesAnyKey } from '../utils/constant-time-compare';
import { LiquidationsWebSocketService } from '../services/liquidations/liquidations.ws.service';
import { SSEManagerService } from '../services/liquidations/sse-manager.service';
import { L4BookService } from '../services/orderbook/l4book.service';
import { TwapLiveService } from '../services/twap/twap-live.service';
import { ElysiumLiveService, type ElysiumLiveBlock } from '../services/elysium/elysium-live.service';
import { AggregatedLiquidation } from '../types/liquidations.types';
import { TwapLiveDelta } from '../types/twap-live.types';
import { L4BookDeltaPayload, L4BookSnapshotPayload } from '../types/l4book.types';
import {
  WSClient,
  WSClientMessage,
  WSServerMessage,
  WSLiquidationFilters,
  WSConnectionStats,
  WSInternalSubscriptionType,
} from '../types/websocket.types';
import { CompletedTrade } from '../types/wallet-events.types';
import { enabledUnlessFalseEnv, positiveIntEnv } from '../utils/env';
import { rateLimitKeyForIp } from '../utils/client-ip';
import { ClientBudget } from '../utils/clientBudget';
import { originAccess } from '../utils/originAccess';
import { callerMeter, classifyCaller } from '../utils/caller-meter';
import { normalizeLiquidationFilters } from './liquidationFilters';

/** The name accepted sockets are counted under by the caller meter. */
const WS_ROUTE = 'WS /ws';

/**
 * Internal WebSocket Server
 * 
 * Exposes our own WebSocket API at /ws for clients (Bot Telegram, Frontend, etc.)
 * 
 * Features:
 * - Public access (no auth required for liquidations - same as SSE)
 * - Rate limiting per IP
 * - Subscription-based filtering
 * - Heartbeat for connection health
 * - Bridges data from LiquidationsWebSocketService
 */
export class InternalWebSocketServer {
  private static instance: InternalWebSocketServer;

  private wss: WebSocketServer | null = null;
  private clients: Map<string, WSClient> = new Map();
  private clientsBySocket: Map<WebSocket, string> = new Map();
  /**
   * Sockets that presented the bot key. Private alerts only ever go to these,
   * so a delivery costs O(bot connections), not O(every public client).
   */
  private authenticatedSockets: Set<WebSocket> = new Set();
  private ipConnectionCount: Map<string, number> = new Map();

  // Rate limiting. The caps are sized for an audience: an idle socket costs
  // tens of KB and the feeds are fan-outs of one upstream (liquidations ~1
  // message a minute), so thousands of viewers are cheap, and a shared IP
  // (CGNAT, office) carries many people. Abuse is bounded by the per-socket
  // message rate and buffered-bytes guard. Env: WS_MAX_CONNECTIONS_PER_IP,
  // WS_MAX_TOTAL_CONNECTIONS, WS_MAX_CONNECTIONS_PER_MINUTE.
  //
  // "Per IP" is per client key, as for the HTTP limiters: the address for
  // IPv4, the /64 for IPv6 (one IPv6 host owns the whole prefix and can pick
  // any address in it, so a count per address was no cap at all for it).
  private static readonly MAX_CONNECTIONS_PER_IP = positiveIntEnv('WS_MAX_CONNECTIONS_PER_IP', 200);
  private static readonly MAX_TOTAL_CONNECTIONS = positiveIntEnv('WS_MAX_TOTAL_CONNECTIONS', 10_000);
  /**
   * New connections one client may open in a minute. The cap above counts
   * the sockets open at once, so opening and closing in a loop was free: each
   * turn is a handshake, a log line and a round of bookkeeping. Above the cap
   * of open sockets on purpose: when the backend restarts, every tab behind
   * one address reconnects within seconds, and all of them must get in.
   */
  private static readonly MAX_CONNECTIONS_PER_MINUTE = positiveIntEnv('WS_MAX_CONNECTIONS_PER_MINUTE', 300);
  private connectionRate = new ClientBudget(InternalWebSocketServer.MAX_CONNECTIONS_PER_MINUTE, 60_000);
  private static readonly MAX_MESSAGES_PER_SECOND = 10;
  /**
   * A public socket is closed once it has sent this many frames past the
   * limit within one second, or has gone past the limit in this many of its
   * seconds in a row. Until 2026-11-11 a client over the limit was answered
   * an error for each frame and kept for good: 200 sockets sending 64 kB
   * frames had this process parse and answer all of them.
   */
  private static readonly MAX_EXCESS_MESSAGES = 20;
  private static readonly MAX_SECONDS_OVER_LIMIT = 5;
  private messageCounters: Map<string, { count: number; resetAt: number; strikes: number }> = new Map();

  /**
   * Subscription types that carry another user's private data (Telegram chat
   * id, watched wallet addresses, PnL) and must NOT be readable by the public.
   * `liquidation`, `l4book` and `twap` stay open — they are market data, same as the SSE feed.
   * A client may subscribe to these only after presenting the bot API key on
   * the upgrade request.
   */
  private static readonly PRIVILEGED_SUBSCRIPTIONS: ReadonlySet<string> = new Set([
    'wallet_event',
    'liquidation_alert',
    'fill_alert',
    'doc_update_alert',
    'bot_announcement',
    'alert',
  ]);

  /** Every subscription type, with the list the INVALID_SUBSCRIPTION error shows. */
  private static readonly SUBSCRIPTION_TYPES: ReadonlySet<string> = new Set([
    'liquidation',
    'l4book',
    'elysium_blocks',
    'wallet_event',
    'liquidation_alert',
    'fill_alert',
    'doc_update_alert',
    'bot_announcement',
    'alert',
    'twap',
  ]);
  private static readonly SUBSCRIPTION_ERROR =
    'Invalid subscription type. Supported: liquidation, l4book, wallet_event, liquidation_alert, fill_alert, doc_update_alert, bot_announcement, alert, twap';

  /**
   * L4 books are expensive to mirror (a few MB of resident state each), so a
   * single client cannot pin an unbounded number of them.
   */
  private static readonly MAX_L4_COINS_PER_CLIENT = 4;
  /** Coin ids across perps (`BTC`), spot (`@107`, `PURR/USDC`), HIP-3 (`xyz:SKHX`) and HIP-4 (`#10250`). */
  private static readonly L4_COIN_PATTERN = /^[A-Za-z0-9@#:/_.-]{1,32}$/;

  /**
   * Unsent backlog past which a public client is dropped (see dropIfBackedUp).
   * Every feed together sends about 14 kB a second and the largest frame, the
   * TWAP snapshot, is about 100 kB (measured on prod, 2026-11-11): 1 MiB is
   * over a minute of everything for a client that stopped reading. It was
   * 4 MiB, 800 MB for the 200 sockets one address may open.
   */
  private static readonly MAX_BUFFERED_BYTES = 1024 * 1024;
  /** The serialized twap snapshot is shared by the subscribers of one second. */
  private static readonly TWAP_SNAPSHOT_CACHE_MS = 1_000;
  /** A client gets a twap snapshot at most this often (a re-subscribe in between only gets `subscribed`). */
  private static readonly TWAP_SNAPSHOT_MIN_GAP_MS = 5_000;

  // Heartbeat
  private static readonly HEARTBEAT_INTERVAL_MS = 30000;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  // Services
  private liquidationsWSService: LiquidationsWebSocketService | null = null;
  private sseManager: SSEManagerService | null = null;
  private l4BookService: L4BookService | null = null;
  private twapService: TwapLiveService | null = null;
  private elysiumLive: ElysiumLiveService | null = null;
  /**
   * Sockets subscribed to `twap`: the 1 s delta goes to these only, and the
   * service is asked for deltas only while this set is not empty.
   */
  private twapSockets: Set<WebSocket> = new Set();
  private twapUnsubscribe: (() => void) | null = null;
  private twapSnapshotCache: { at: number; serialized: string } | null = null;
  private twapSnapshotSentAt: WeakMap<WebSocket, number> = new WeakMap();

  private constructor() {}

  /**
   * Get singleton instance
   */
  public static getInstance(): InternalWebSocketServer {
    if (!InternalWebSocketServer.instance) {
      InternalWebSocketServer.instance = new InternalWebSocketServer();
    }
    return InternalWebSocketServer.instance;
  }

  /**
   * Initialize and attach to HTTP server
   */
  public initialize(httpServer: HTTPServer): void {
    if (this.wss) {
      logDeduplicator.warn('InternalWebSocketServer: Already initialized');
      return;
    }

    // Create WebSocket server attached to HTTP server at /ws path
    this.wss = new WebSocketServer({
      server: httpServer,
      path: '/ws',
      maxPayload: 64 * 1024, // 64KB max message size
      // A client over a cap is refused here, before the handshake completes:
      // it gets one HTTP answer and no socket. Accepting it and closing it
      // right after (as before) completed the upgrade for every attempt.
      verifyClient: (info, done) => {
        const refusal = this.refuseUpgrade(info.req, info.origin);
        if (refusal) done(false, refusal.status, refusal.reason, refusal.headers);
        else done(true);
      },
    });

    // Setup event handlers
    this.wss.on('connection', (ws, req) => this.handleConnection(ws, req));
    this.wss.on('error', (error) => this.handleServerError(error));

    // Start heartbeat
    this.startHeartbeat();

    // Subscribe to liquidation events from LiquidationsWebSocketService
    this.liquidationsWSService = LiquidationsWebSocketService.getInstance();
    this.liquidationsWSService.onProcessedLiquidation((liquidations) => {
      this.broadcastLiquidations(liquidations);
    });

    // Also subscribe to SSE manager for backward compatibility during migration
    this.sseManager = SSEManagerService.getInstance();

    // L4 order books — fanned out per coin to whoever is watching that coin.
    // The service itself only mirrors a coin while at least one client holds it.
    this.l4BookService = L4BookService.getInstance();
    this.l4BookService.onSnapshot((payload) => this.broadcastL4Snapshot(payload));
    this.l4BookService.onDelta((payload) => this.broadcastL4Delta(payload));
    this.l4BookService.onUnavailable((coin) => this.broadcastL4Unavailable(coin));

    // Live TWAPs — one book shared by every viewer; deltas are requested from
    // it only while somebody is subscribed (see attachTwap).
    this.twapService = TwapLiveService.getInstance();

    // Elysium mainnet new blocks, streamed from the archive node's WS and
    // fanned out to whoever is on the `elysium_blocks` channel. No-op unless a
    // mainnet WS is configured (the service self-guards).
    this.elysiumLive = ElysiumLiveService.getInstance();
    this.elysiumLive.onBlocks((blocks) => this.broadcastElysiumBlocks(blocks));
    this.elysiumLive.start();

    logDeduplicator.info('InternalWebSocketServer: Initialized', {
      path: '/ws',
      maxPayload: '64KB',
    });
  }

  /**
   * Shutdown the WebSocket server
   */
  public shutdown(): void {
    // Stop heartbeat
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    // Close all client connections
    for (const [, ws] of this.clientsBySocket.entries()) {
      const client = this.clients.get(ws);
      if (client) {
        // Note: ws is the client ID here, need to get actual socket
      }
    }

    // Close all sockets
    if (this.wss) {
      for (const ws of this.wss.clients) {
        ws.close(1001, 'Server shutdown');
      }
      this.wss.close();
      this.wss = null;
    }

    this.clients.clear();
    this.clientsBySocket.clear();
    this.ipConnectionCount.clear();
    this.messageCounters.clear();
    this.connectionRate = new ClientBudget(InternalWebSocketServer.MAX_CONNECTIONS_PER_MINUTE, 60_000);

    // Drops the mirrored books and the upstream HypeDexer socket with them.
    this.l4BookService?.shutdown();
    this.l4BookService = null;

    // Closes the Elysium archive WS and its flush timer.
    this.elysiumLive?.stop();
    this.elysiumLive = null;

    this.twapUnsubscribe?.();
    this.twapUnsubscribe = null;
    this.twapSockets.clear();
    this.twapSnapshotCache = null;
    this.twapSnapshotSentAt = new WeakMap();
    this.twapService = null;

    logDeduplicator.info('InternalWebSocketServer: Shutdown complete');
  }

  /**
   * Get connection statistics
   */
  public getStats(): WSConnectionStats {
    let authenticatedCount = 0;
    const subscriptionCounts: Record<string, number> = {
      liquidation: 0,
      l4book: 0,
      wallet_event: 0,
      liquidation_alert: 0,
      fill_alert: 0,
      doc_update_alert: 0,
      bot_announcement: 0,
      alert: 0,
      twap: 0,
    };

    for (const client of this.clients.values()) {
      if (client.isAuthenticated) {
        authenticatedCount++;
      }
      for (const sub of client.subscriptions) {
        subscriptionCounts[sub.type] = (subscriptionCounts[sub.type] || 0) + 1;
      }
    }

    return {
      totalConnections: this.clients.size,
      authenticatedConnections: authenticatedCount,
      uniqueIps: this.ipConnectionCount.size,
      subscriptionsByType: subscriptionCounts,
      messagesPerSecond: 0, // TODO: track this
      uptime: process.uptime(),
    };
  }

  // ============================================================================
  // PRIVATE METHODS
  // ============================================================================

  /**
   * Resolve the real client IP behind Railway's single edge proxy.
   *
   * The proxy APPENDS the real client address to the right of any
   * `X-Forwarded-For` the client sent, so the RIGHTMOST entry is the one the
   * client cannot forge — mirroring the HTTP app's `trust proxy: 1`. The old
   * code took the leftmost entry, which is fully attacker-controlled and let a
   * single host masquerade as unlimited distinct IPs to bypass the per-IP cap.
   */
  private resolveClientIp(req: IncomingMessage): string {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.length > 0) {
      const parts = xff.split(',').map((p) => p.trim()).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
    return req.socket.remoteAddress || 'unknown';
  }

  /**
   * True when the upgrade request carries a valid bot API key, granting access
   * to the privileged alert channels. Accepts the same `Authorization: Bot
   * <key>` scheme the bot already uses for HTTP, plus a `?key=` query fallback
   * for WS clients that cannot set upgrade headers. Compared in constant time.
   *
   * A key in a URL ends up in proxy and access logs, so the fallback can be
   * switched off with WS_ALLOW_BOT_KEY_IN_QUERY=false once the bot sends the
   * header. It stays on by default because the bot's repo may still use it, and
   * cutting it blindly would silently stop its alerts; each connection that
   * still authenticates through the query is logged (without the key or URL).
   */
  private isBotUpgrade(req: IncomingMessage): boolean {
    const validKeys = [
      process.env.TELEGRAM_BOT_API_KEY,
      process.env.TELEGRAM_BOT_API_KEY_SECONDARY,
    ].filter(Boolean) as string[];
    if (validKeys.length === 0) return false;

    const authHeader = req.headers['authorization'];
    let provided: string | undefined;
    let viaQuery = false;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bot ')) {
      provided = authHeader.slice(4);
    } else if (req.url && enabledUnlessFalseEnv('WS_ALLOW_BOT_KEY_IN_QUERY')) {
      // req.url is path + query only; a fixed base is fine for parsing.
      const key = new URL(req.url, 'http://localhost').searchParams.get('key');
      if (key) {
        provided = key;
        viaQuery = true;
      }
    }
    if (!provided) return false;
    if (!matchesAnyKey(provided, validKeys)) return false;
    if (viaQuery) {
      logDeduplicator.warn(
        'InternalWebSocketServer: bot authenticated with ?key= in the URL; send "Authorization: Bot <key>" instead, then set WS_ALLOW_BOT_KEY_IN_QUERY=false',
      );
    }
    return true;
  }

  /**
   * Why an upgrade request is refused, or null to accept it. Runs before the
   * handshake completes, synchronously with the acceptance that follows it,
   * so the counts it reads cannot move in between.
   *
   * - Origin: a browser always sends one, and only our own pages and the
   *   front's preview deployments may open the socket from a browser (the same
   *   rule as the HTTP API's CORS, see originAccess). Without the
   *   check any site could feed its visitors from this socket, each from their
   *   own address and so outside every per-client cap. No Origin is not a
   *   browser (the Telegram bot, a script) and is accepted, as on the HTTP API.
   *   WS_CHECK_ORIGIN=false switches the check off.
   * - The caps on open sockets, per client and in all.
   * - The client's new connections of the minute.
   */
  private refuseUpgrade(
    req: IncomingMessage,
    origin: string | undefined
  ): { status: number; reason: string; headers?: Record<string, string> } | null {
    if (origin && enabledUnlessFalseEnv('WS_CHECK_ORIGIN') && originAccess(origin) === 'none') {
      logDeduplicator.warn('InternalWebSocketServer: origin refused', { origin: origin.slice(0, 120) });
      return { status: 403, reason: 'Origin not allowed' };
    }
    const client = rateLimitKeyForIp(this.resolveClientIp(req));
    if (!this.checkConnectionLimits(client)) {
      return { status: 429, reason: 'Connection limit exceeded', headers: { 'Retry-After': '5' } };
    }
    if (!this.connectionRate.take(client, 1)) {
      logDeduplicator.warn('InternalWebSocketServer: too many new connections in a minute', { ip: client });
      return { status: 429, reason: 'Too many connections', headers: { 'Retry-After': String(this.connectionRate.retryAfterS()) } };
    }
    return null;
  }

  /**
   * Handle new WebSocket connection
   */
  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    // The client key the caps are counted under: the address, or its /64 for IPv6.
    const ip = rateLimitKeyForIp(this.resolveClientIp(req));

    // Checked at the upgrade already (refuseUpgrade); kept as a second line.
    if (!this.checkConnectionLimits(ip)) {
      // The refused socket keeps receiving frames until its close completes.
      // Without an 'error' listener, one invalid frame from it (unmasked,
      // oversized) is an uncaughtException, and the process exits.
      ws.on('error', () => undefined);
      ws.close(1008, 'Connection limit exceeded');
      return;
    }

    // Authenticate the upgrade against the bot API key. The Telegram bot is the
    // only legitimate consumer of the privileged alert channels; anyone else
    // connects unauthenticated and is limited to public market data.
    const isAuthenticated = this.isBotUpgrade(req);
    // One accepted socket = one call of `WS /ws` (see caller-meter.ts). The bot may give its key
    // in the URL, which the headers alone do not show.
    callerMeter.record(isAuthenticated ? 'bot' : classifyCaller(req.headers), WS_ROUTE, ip);

    // Create client
    const clientId = randomUUID();
    const client: WSClient = {
      id: clientId,
      ip,
      connectedAt: Date.now(),
      lastActivity: Date.now(),
      subscriptions: [],
      isAuthenticated,
    };

    this.clients.set(clientId, client);
    this.clientsBySocket.set(ws, clientId);
    if (isAuthenticated) this.authenticatedSockets.add(ws);
    this.incrementIpCount(ip);

    // Setup socket event handlers
    ws.on('message', (data) => this.handleMessage(ws, clientId, data));
    ws.on('close', (code, reason) => this.handleClose(ws, clientId, code, reason.toString()));
    ws.on('error', (error) => this.handleClientError(ws, clientId, error));
    ws.on('pong', () => this.handlePong(clientId));

    // Send connected message
    this.sendMessage(ws, {
      type: 'connected',
      data: { clientId },
      timestamp: new Date().toISOString(),
    });

    logDeduplicator.info('InternalWebSocketServer: Client connected', {
      clientId,
      ip,
      totalClients: this.clients.size,
    });
  }

  /**
   * Handle incoming message from client
   */
  private handleMessage(ws: WebSocket, clientId: string, data: Buffer | ArrayBuffer | Buffer[]): void {
    const client = this.clients.get(clientId);
    if (!client) return;
    // Being closed (see below): what it still sends is not looked at.
    if (ws.readyState !== WebSocket.OPEN) return;

    // Rate limiting
    const verdict = this.checkMessageRateLimit(clientId);
    if (verdict !== 'ok') {
      // One answer for the first frame over the limit, none for the rest of the second.
      if (verdict.first) {
        this.sendMessage(ws, {
          type: 'error',
          error: 'Rate limit exceeded',
          code: 'RATE_LIMIT',
          timestamp: new Date().toISOString(),
        });
      }
      // The authenticated bot is never cut for its rate: its alerts would be lost.
      if (verdict.close && !client.isAuthenticated) {
        logDeduplicator.warn('InternalWebSocketServer: Closing client over the message rate', { clientId, ip: client.ip });
        ws.close(1008, 'Rate limit exceeded');
        // A client that ignores the close frame keeps the socket: cut it shortly after.
        setTimeout(() => ws.terminate(), 2_000).unref();
      }
      return;
    }

    client.lastActivity = Date.now();

    try {
      const message: WSClientMessage = JSON.parse(data.toString());

      switch (message.method) {
        case 'subscribe':
          this.handleSubscribe(ws, client, message);
          break;

        case 'unsubscribe':
          this.handleUnsubscribe(ws, client, message);
          break;

        case 'ping':
          this.sendMessage(ws, {
            type: 'heartbeat',
            timestamp: new Date().toISOString(),
          });
          break;

        default:
          this.sendMessage(ws, {
            type: 'error',
            // Fixed text: the method is the client's own, up to 64 kB of it.
            error: 'Unknown method',
            code: 'UNKNOWN_METHOD',
            timestamp: new Date().toISOString(),
          });
      }
    } catch (error) {
      this.sendMessage(ws, {
        type: 'error',
        error: 'Invalid message format',
        code: 'INVALID_FORMAT',
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * Handle subscribe request
   */
  private handleSubscribe(ws: WebSocket, client: WSClient, message: WSClientMessage): void {
    const subType = message.subscription?.type;

    if (!subType || !InternalWebSocketServer.SUBSCRIPTION_TYPES.has(subType)) {
      this.sendMessage(ws, {
        type: 'error',
        error: InternalWebSocketServer.SUBSCRIPTION_ERROR,
        code: 'INVALID_SUBSCRIPTION',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // Privileged channels carry another user's private data — refuse them to
    // any client that did not authenticate on the upgrade. `liquidation` (public
    // market data) is intentionally exempt.
    if (InternalWebSocketServer.PRIVILEGED_SUBSCRIPTIONS.has(subType) && !client.isAuthenticated) {
      logDeduplicator.warn('InternalWebSocketServer: Unauthenticated privileged subscription refused', {
        clientId: client.id,
        ip: client.ip,
        subType,
      });
      this.sendMessage(ws, {
        type: 'error',
        error: 'Authentication required for this subscription',
        code: 'UNAUTHORIZED',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // `l4book` is coin-scoped rather than one-per-type: a client holds one
    // subscription per coin, each reference-counted in the book service.
    if (subType === 'l4book') {
      this.handleL4BookSubscribe(ws, client, message.subscription?.coin);
      return;
    }

    // Only `liquidation` carries filters, and they come from an anonymous
    // client: validate and normalize them before storing anything, so the
    // broadcast loop only ever sees well-formed values. Other channels never
    // read filters, so they keep an empty set.
    let filters: WSLiquidationFilters = {};
    if (subType === 'liquidation') {
      const normalized = normalizeLiquidationFilters(message.subscription?.filters);
      if (!normalized.ok) {
        this.sendMessage(ws, {
          type: 'error',
          error: normalized.error,
          code: 'INVALID_FILTERS',
          timestamp: new Date().toISOString(),
        });
        return;
      }
      filters = normalized.filters;
    }

    // Check if already subscribed to this type
    const existingIndex = client.subscriptions.findIndex((s) => s.type === subType);
    if (existingIndex >= 0) {
      // Update existing subscription filters (wallet_event, liquidation_alert have no filters)
      if (subType === 'liquidation') {
        client.subscriptions[existingIndex].filters = filters;
      }
    } else {
      // Add new subscription
      client.subscriptions.push({
        type: subType,
        filters,
        subscribedAt: Date.now(),
      });
    }

    this.sendMessage(ws, {
      type: 'subscribed',
      data: {
        type: subType,
        filters,
      },
      timestamp: new Date().toISOString(),
    });

    // Re-subscribing re-sends the snapshot (it is how a client resyncs), at most every few seconds.
    if (subType === 'twap') {
      this.attachTwap(ws);
      this.sendTwapSnapshot(ws);
    }

    logDeduplicator.info('InternalWebSocketServer: Client subscribed', {
      clientId: client.id,
      type: subType,
    });

    if (subType === 'doc_update_alert') {
      logDeduplicator.info(
        'InternalWebSocketServer: [doc_ws] Bot subscribed to doc_update_alert — will receive Hyperliquid docs update fan-out',
        { clientId: client.id, ip: client.ip }
      );
    }

    if (subType === 'bot_announcement') {
      logDeduplicator.info(
        'InternalWebSocketServer: [announce_ws] Bot subscribed to bot_announcement — will receive changelog broadcasts',
        { clientId: client.id, ip: client.ip }
      );
    }
  }

  /**
   * Handle unsubscribe request
   */
  private handleUnsubscribe(ws: WebSocket, client: WSClient, message: WSClientMessage): void {
    const subType = message.subscription?.type;

    if (!subType || !InternalWebSocketServer.SUBSCRIPTION_TYPES.has(subType)) {
      this.sendMessage(ws, {
        type: 'error',
        error: InternalWebSocketServer.SUBSCRIPTION_ERROR,
        code: 'INVALID_SUBSCRIPTION',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (subType === 'l4book') {
      // No coin given ⇒ drop every book this client holds.
      const coin = message.subscription?.coin;
      this.releaseL4Books(client, coin);
    } else {
      const index = client.subscriptions.findIndex((s) => s.type === subType);
      if (index >= 0) {
        client.subscriptions.splice(index, 1);
      }
      if (subType === 'twap') this.detachTwap(ws);
    }

    this.sendMessage(ws, {
      type: 'unsubscribed',
      data: { type: subType },
      timestamp: new Date().toISOString(),
    });

    logDeduplicator.info('InternalWebSocketServer: Client unsubscribed', {
      clientId: client.id,
      type: subType,
    });
  }

  /**
   * Handle client disconnect
   */
  private handleClose(ws: WebSocket, clientId: string, code: number, reason: string): void {
    const client = this.clients.get(clientId);
    if (!client) return;

    // Release every mirrored book this client held, or the service keeps
    // paying for upstream feeds nobody is watching.
    this.releaseL4Books(client);
    this.detachTwap(ws);

    this.decrementIpCount(client.ip);
    this.clients.delete(clientId);
    this.clientsBySocket.delete(ws);
    this.authenticatedSockets.delete(ws);
    this.messageCounters.delete(clientId);

    logDeduplicator.info('InternalWebSocketServer: Client disconnected', {
      clientId,
      code,
      reason,
      totalClients: this.clients.size,
    });
  }

  /**
   * Handle client error
   */
  private handleClientError(ws: WebSocket, clientId: string, error: Error): void {
    logDeduplicator.error('InternalWebSocketServer: Client error', {
      clientId,
      error: error.message,
    });
  }

  /**
   * Handle pong response
   */
  private handlePong(clientId: string): void {
    const client = this.clients.get(clientId);
    if (client) {
      client.lastActivity = Date.now();
    }
  }

  /**
   * Handle server error
   */
  private handleServerError(error: Error): void {
    logDeduplicator.error('InternalWebSocketServer: Server error', {
      error: error.message,
    });
  }

  /**
   * Broadcast liquidations to all subscribed clients
   * Pre-serializes each message once to avoid redundant JSON.stringify per client.
   */
  private broadcastElysiumBlocks(blocks: ElysiumLiveBlock[]): void {
    if (!this.wss || blocks.length === 0) return;
    const serialized = JSON.stringify({
      type: 'elysium_blocks',
      data: blocks,
      timestamp: new Date().toISOString(),
    } satisfies WSServerMessage);

    for (const [ws, clientId] of this.clientsBySocket) {
      // One client's failure must never stop delivery to the rest.
      try {
        const client = this.clients.get(clientId);
        if (!client?.subscriptions.some((s) => s.type === 'elysium_blocks')) continue;
        this.sendRawMessage(ws, serialized);
      } catch (error) {
        logDeduplicator.warn('InternalWebSocketServer: Elysium blocks broadcast failed for one client', {
          clientId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private broadcastLiquidations(liquidations: AggregatedLiquidation[]): void {
    if (!this.wss || liquidations.length === 0) return;

    // Pre-serialize each liquidation message once before the client loop
    const timestamp = new Date().toISOString();
    const serializedMessages = liquidations.map((liq) => ({
      liq,
      serialized: JSON.stringify({
        type: 'liquidation',
        data: liq,
        timestamp,
      } satisfies WSServerMessage),
    }));

    let sentCount = 0;

    for (const [ws, clientId] of this.clientsBySocket) {
      // One client's failure must never stop delivery to the clients after it
      // in the Map (the caller only logs and drops the whole broadcast).
      try {
        const client = this.clients.get(clientId);
        if (!client) continue;

        // Check if client is subscribed to liquidations
        const subscription = client.subscriptions.find((s) => s.type === 'liquidation');
        if (!subscription) continue;

        const filters = subscription.filters;
        const hasFilters =
          (filters.coins && filters.coins.length > 0) ||
          (filters.minAmountUsd !== undefined && filters.minAmountUsd !== null) ||
          (filters.wallets && filters.wallets.length > 0);

        if (hasFilters) {
          // Filter first, then send matching pre-serialized messages
          const filtered = serializedMessages.filter((m) =>
            this.matchesFilters(m.liq, filters)
          );
          if (filtered.length === 0) continue;

          for (const { serialized } of filtered) {
            this.sendRawMessage(ws, serialized);
          }
        } else {
          // No filters — send all pre-serialized messages directly
          for (const { serialized } of serializedMessages) {
            this.sendRawMessage(ws, serialized);
          }
        }

        sentCount++;
      } catch (error) {
        logDeduplicator.warn('InternalWebSocketServer: Liquidation broadcast failed for one client', {
          clientId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (sentCount > 0) {
      logDeduplicator.info('InternalWebSocketServer: Broadcast liquidations', {
        liquidationCount: liquidations.length,
        clientCount: sentCount,
      });
    }
  }

  // ============================================================================
  // LIVE TWAPS
  // ============================================================================

  /** Add a viewer; the first one starts the delta feed from the book. */
  private attachTwap(ws: WebSocket): void {
    this.twapSockets.add(ws);
    if (!this.twapUnsubscribe && this.twapService) {
      this.twapUnsubscribe = this.twapService.onDelta((delta) => this.broadcastTwapDelta(delta));
    }
  }

  /** Remove a viewer; the last one stops the feed, so nothing is built for nobody. */
  private detachTwap(ws: WebSocket): void {
    if (!this.twapSockets.delete(ws)) return;
    if (this.twapSockets.size === 0 && this.twapUnsubscribe) {
      this.twapUnsubscribe();
      this.twapUnsubscribe = null;
    }
  }

  /**
   * The book's snapshot is hundreds of entries: serialized once a second for
   * every subscriber of that second, and a client gets one every
   * TWAP_SNAPSHOT_MIN_GAP_MS at most, so re-subscribing in a loop costs nothing.
   */
  private sendTwapSnapshot(ws: WebSocket): void {
    if (!this.twapService) return;
    const now = Date.now();
    const last = this.twapSnapshotSentAt.get(ws);
    if (last !== undefined && now - last < InternalWebSocketServer.TWAP_SNAPSHOT_MIN_GAP_MS) return;

    let cache = this.twapSnapshotCache;
    if (!cache || now - cache.at >= InternalWebSocketServer.TWAP_SNAPSHOT_CACHE_MS || now < cache.at) {
      cache = {
        at: now,
        serialized: JSON.stringify({
          type: 'twap_snapshot',
          data: this.twapService.getSnapshot(),
          timestamp: new Date(now).toISOString(),
        } satisfies WSServerMessage),
      };
      this.twapSnapshotCache = cache;
    }
    this.twapSnapshotSentAt.set(ws, now);
    this.sendRawMessage(ws, cache.serialized);
  }

  /** One serialization for every viewer, through the backpressure guard. */
  private broadcastTwapDelta(delta: TwapLiveDelta): void {
    if (!this.wss || this.twapSockets.size === 0) return;

    const serialized = JSON.stringify({
      type: 'twap_delta',
      data: delta,
      timestamp: new Date().toISOString(),
    } satisfies WSServerMessage);

    // Copy: dropIfBackedUp may terminate a socket whose close handler edits the set.
    for (const ws of [...this.twapSockets]) {
      this.sendRawMessage(ws, serialized);
    }
  }

  // ============================================================================
  // L4 ORDER BOOKS
  // ============================================================================

  /**
   * Subscribe a client to one coin's L4 book. Answers immediately with a
   * snapshot when the book is already warm, so a viewer joining a coin someone
   * else is already watching renders without waiting for upstream.
   */
  private handleL4BookSubscribe(ws: WebSocket, client: WSClient, coin?: string): void {
    if (!coin || !InternalWebSocketServer.L4_COIN_PATTERN.test(coin)) {
      this.sendMessage(ws, {
        type: 'error',
        error: 'l4book requires a valid `coin` (e.g. "BTC", "@107", "xyz:SKHX", "#10250")',
        code: 'INVALID_COIN',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const normalized = coin.toLowerCase();
    const held = client.subscriptions.filter((s) => s.type === 'l4book');

    if (held.some((s) => s.coin?.toLowerCase() === normalized)) {
      // Already watching this coin — re-send the current book rather than
      // taking a second reference.
      const existing = this.l4BookService?.getSnapshot(coin);
      if (existing) this.sendL4Snapshot(ws, existing);
      return;
    }

    if (held.length >= InternalWebSocketServer.MAX_L4_COINS_PER_CLIENT) {
      this.sendMessage(ws, {
        type: 'error',
        error: `At most ${InternalWebSocketServer.MAX_L4_COINS_PER_CLIENT} order books per connection`,
        code: 'TOO_MANY_BOOKS',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const service = this.l4BookService ?? L4BookService.getInstance();
    const snapshot = service.acquire(coin);

    // `acquire` returns null both while the first snapshot is in flight and
    // when the mirror is at capacity; `books` distinguishes them.
    if (snapshot === null && !service.getStats().some((s) => s.coin.toLowerCase() === normalized)) {
      this.sendMessage(ws, {
        type: 'error',
        error: 'Order book capacity reached, try again shortly',
        code: 'BOOK_CAPACITY',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    client.subscriptions.push({
      type: 'l4book',
      filters: {},
      coin,
      subscribedAt: Date.now(),
    });

    this.sendMessage(ws, {
      type: 'subscribed',
      data: { type: 'l4book', coin },
      timestamp: new Date().toISOString(),
    });

    if (snapshot) this.sendL4Snapshot(ws, snapshot);

    logDeduplicator.info('InternalWebSocketServer: Client subscribed to l4book', {
      clientId: client.id,
      coin,
      warm: snapshot !== null,
    });
  }

  /**
   * Release this client's L4 books — one coin when given, otherwise all of
   * them (unsubscribe-all, or disconnect).
   */
  private releaseL4Books(client: WSClient, coin?: string): void {
    const service = this.l4BookService;
    const normalized = coin?.toLowerCase();

    for (let i = client.subscriptions.length - 1; i >= 0; i--) {
      const sub = client.subscriptions[i];
      if (sub.type !== 'l4book') continue;
      if (normalized && sub.coin?.toLowerCase() !== normalized) continue;

      client.subscriptions.splice(i, 1);
      if (sub.coin) service?.release(sub.coin);
    }
  }

  private sendL4Snapshot(ws: WebSocket, payload: L4BookSnapshotPayload): void {
    this.sendMessage(ws, {
      type: 'l4book_snapshot',
      data: payload,
      timestamp: new Date().toISOString(),
    });
  }

  /** Fan a book frame out to every client watching that coin. */
  private broadcastL4(
    coin: string,
    type: 'l4book_snapshot' | 'l4book_delta' | 'l4book_unavailable',
    data: unknown
  ): void {
    if (!this.wss) return;

    const normalized = coin.toLowerCase();
    const serialized = JSON.stringify({
      type,
      data,
      timestamp: new Date().toISOString(),
    } satisfies WSServerMessage);

    for (const [ws, clientId] of this.clientsBySocket) {
      const client = this.clients.get(clientId);
      if (!client) continue;
      if (!client.subscriptions.some((s) => s.type === 'l4book' && s.coin?.toLowerCase() === normalized)) {
        continue;
      }
      this.sendRawMessage(ws, serialized);
    }
  }

  private broadcastL4Snapshot(payload: L4BookSnapshotPayload): void {
    this.broadcastL4(payload.coin, 'l4book_snapshot', payload);
  }

  private broadcastL4Delta(payload: L4BookDeltaPayload): void {
    this.broadcastL4(payload.coin, 'l4book_delta', payload);
  }

  private broadcastL4Unavailable(coin: string): void {
    this.broadcastL4(coin, 'l4book_unavailable', { coin, reason: 'no_book' });
  }

  /**
   * Send a serialized privileged message to every authenticated client that
   * subscribed to `type`. Returns how many received it.
   */
  private sendToSubscribers(type: WSInternalSubscriptionType, serialized: string): number {
    let sentCount = 0;
    for (const ws of this.authenticatedSockets) {
      const clientId = this.clientsBySocket.get(ws);
      const client = clientId ? this.clients.get(clientId) : undefined;
      if (!client || !client.subscriptions.some((s) => s.type === type)) continue;
      this.sendRawMessage(ws, serialized);
      sentCount++;
    }
    return sentCount;
  }

  /**
   * Generic alert channel: any alert type the backend formats as text. The
   * bot forwards `message` to `telegramId` without knowing the type, so new
   * alert types need no bot release. `kind` is informational (logs, metrics).
   * @returns Number of WebSocket clients that received the message.
   */
  public broadcastAlert(telegramId: string, message: string, kind: string): number {
    if (!this.wss) return 0;
    const serialized = JSON.stringify({
      type: 'alert',
      data: { telegramId, message, kind },
      timestamp: new Date().toISOString(),
    } satisfies WSServerMessage);
    return this.sendToSubscribers('alert', serialized);
  }

  /**
   * Broadcast a wallet event to all clients subscribed to 'wallet_event'.
   * The Telegram bot (1 connected client) receives the event and routes it
   * to the correct Telegram user via telegramId in the payload.
   */
  public broadcastWalletEvent(
    telegramId: string,
    trade: CompletedTrade,
    subscriptionName: string
  ): void {
    if (!this.wss) return;

    const serialized = JSON.stringify({
      type: 'wallet_event',
      data: { telegramId, trade, subscriptionName },
      timestamp: new Date().toISOString(),
    } satisfies WSServerMessage);

    const sentCount = this.sendToSubscribers('wallet_event', serialized);

    if (sentCount > 0) {
      logDeduplicator.debug('InternalWebSocketServer: Broadcast wallet event', {
        telegramId,
        tradeId: trade.tradeId,
        coin: trade.coin,
        clientCount: sentCount,
      });
    }
  }

  /**
   * Broadcast a liquidation alert to all clients subscribed to 'liquidation_alert'.
   * The Telegram bot (1 connected client) receives the event and routes it
   * to the correct Telegram user via telegramId in the payload.
   */
  public broadcastLiquidationAlert(telegramId: string, message: string): number {
    if (!this.wss) return 0;

    const serialized = JSON.stringify({
      type: 'liquidation_alert',
      data: { telegramId, message },
      timestamp: new Date().toISOString(),
    } satisfies WSServerMessage);

    const sentCount = this.sendToSubscribers('liquidation_alert', serialized);

    if (sentCount > 0) {
      logDeduplicator.debug('InternalWebSocketServer: Broadcast liquidation alert', {
        telegramId,
        clientCount: sentCount,
      });
    }

    return sentCount;
  }

  /**
   * Broadcast a fill alert to all clients subscribed to 'fill_alert'.
   * The Telegram bot (1 connected client) receives the event and routes it
   * to the correct Telegram user via telegramId in the payload.
   */
  public broadcastFillAlert(telegramId: string, message: string): number {
    if (!this.wss) return 0;

    const serialized = JSON.stringify({
      type: 'fill_alert',
      data: { telegramId, message },
      timestamp: new Date().toISOString(),
    } satisfies WSServerMessage);

    const sentCount = this.sendToSubscribers('fill_alert', serialized);

    if (sentCount > 0) {
      logDeduplicator.debug('InternalWebSocketServer: Broadcast fill alert', {
        telegramId,
        clientCount: sentCount,
      });
    }

    return sentCount;
  }

  /**
   * Broadcast bot changelog announcement to clients subscribed to `bot_announcement` (Telegram bot).
   * @returns Number of WebSocket clients that received the message.
   */
  public broadcastBotAnnouncement(telegramId: string, message: string): number {
    if (!this.wss) return 0;

    const serialized = JSON.stringify({
      type: 'bot_announcement',
      data: { telegramId, message },
      timestamp: new Date().toISOString(),
    } satisfies WSServerMessage);

    const sentCount = this.sendToSubscribers('bot_announcement', serialized);

    if (sentCount === 0) {
      logDeduplicator.warn('InternalWebSocketServer: [announce_ws] Broadcast bot announcement to 0 clients (bot disconnected?)', {
        telegramId,
      });
    }

    return sentCount;
  }

  /**
   * Broadcast Hyperliquid doc update alert to clients subscribed to `doc_update_alert` (Telegram bot).
   * @returns Number of WebSocket clients that received the message.
   */
  public broadcastDocUpdateAlert(telegramId: string, message: string): number {
    if (!this.wss) return 0;

    const serialized = JSON.stringify({
      type: 'doc_update_alert',
      data: { telegramId, message },
      timestamp: new Date().toISOString(),
    } satisfies WSServerMessage);

    const sentCount = this.sendToSubscribers('doc_update_alert', serialized);

    if (sentCount > 0) {
      logDeduplicator.info('InternalWebSocketServer: Broadcast doc update alert', {
        telegramId,
        clientCount: sentCount,
      });
    } else {
      logDeduplicator.warn('InternalWebSocketServer: [doc_ws] Broadcast doc update alert to 0 clients (bot disconnected?)', {
        telegramId,
      });
    }

    return sentCount;
  }

  /**
   * Check if a single liquidation matches the client's subscription filters
   */
  private matchesFilters(
    liq: AggregatedLiquidation,
    filters: WSLiquidationFilters
  ): boolean {
    // Filter by coins
    if (filters.coins && filters.coins.length > 0) {
      if (!filters.coins.some((c) => c.toUpperCase() === liq.coin.toUpperCase())) {
        return false;
      }
    }

    // Filter by minimum amount
    if (filters.minAmountUsd && liq.notional_total < filters.minAmountUsd) {
      return false;
    }

    // Filter by wallets
    if (filters.wallets && filters.wallets.length > 0) {
      if (!filters.wallets.some((w) => w.toLowerCase() === liq.liquidated_user.toLowerCase())) {
        return false;
      }
    }

    return true;
  }

  /**
   * Send message to client
   */
  private sendMessage(ws: WebSocket, message: WSServerMessage): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (this.dropIfBackedUp(ws)) return;

    try {
      ws.send(JSON.stringify(message));
    } catch (error) {
      logDeduplicator.error('InternalWebSocketServer: Send error', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Send a pre-serialized message string to client (avoids redundant JSON.stringify)
   */
  private sendRawMessage(ws: WebSocket, serialized: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (this.dropIfBackedUp(ws)) return;

    try {
      ws.send(serialized);
    } catch (error) {
      logDeduplicator.error('InternalWebSocketServer: Send error', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * A client that stops reading (backgrounded phone, dead link TCP has not
   * noticed yet) makes `ws.send` queue frames in this process's memory without
   * bound — the L4 deltas of a busy coin add up fast. Past MAX_BUFFERED_BYTES a
   * public client is disconnected: the browser reconnects and resyncs from a
   * fresh snapshot. The authenticated bot keeps its backlog, as before: its
   * alerts are already marked as sent and would be lost.
   */
  private dropIfBackedUp(ws: WebSocket): boolean {
    if (ws.bufferedAmount <= InternalWebSocketServer.MAX_BUFFERED_BYTES) return false;

    const clientId = this.clientsBySocket.get(ws);
    const client = clientId ? this.clients.get(clientId) : undefined;
    if (client?.isAuthenticated) return false;

    logDeduplicator.warn('InternalWebSocketServer: Dropping client that is not reading', {
      clientId,
      ip: client?.ip,
      bufferedAmount: ws.bufferedAmount,
    });
    ws.terminate();
    return true;
  }

  /**
   * Start heartbeat interval
   */
  private startHeartbeat(): void {
    if (this.heartbeatTimer) return;

    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      const timeout = InternalWebSocketServer.HEARTBEAT_INTERVAL_MS * 2;

      for (const [ws, clientId] of this.clientsBySocket) {
        const client = this.clients.get(clientId);
        if (!client) continue;

        // Check for inactive clients
        if (now - client.lastActivity > timeout) {
          logDeduplicator.info('InternalWebSocketServer: Closing inactive client', {
            clientId,
            lastActivity: client.lastActivity,
          });
          ws.close(1000, 'Inactive');
          continue;
        }

        // Send ping
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      }
    }, InternalWebSocketServer.HEARTBEAT_INTERVAL_MS);
  }

  /**
   * Check connection limits
   */
  private checkConnectionLimits(ip: string): boolean {
    // Check total connections
    if (this.clients.size >= InternalWebSocketServer.MAX_TOTAL_CONNECTIONS) {
      logDeduplicator.warn('InternalWebSocketServer: Max total connections reached');
      return false;
    }

    // Check per-IP connections
    const ipCount = this.ipConnectionCount.get(ip) || 0;
    if (ipCount >= InternalWebSocketServer.MAX_CONNECTIONS_PER_IP) {
      logDeduplicator.warn('InternalWebSocketServer: Max connections per IP reached', { ip });
      return false;
    }

    return true;
  }

  /**
   * Counts one frame of a client against its second. 'ok' within the limit;
   * over it, `first` marks the first such frame of the second (the one that
   * is answered) and `close` a socket that sent too many over it in this
   * second, or went over it too many seconds in a row.
   */
  private checkMessageRateLimit(clientId: string): 'ok' | { first: boolean; close: boolean } {
    const now = Date.now();
    const counter = this.messageCounters.get(clientId);

    if (!counter || now > counter.resetAt) {
      // A new second. The one before counts as a strike when it went over the limit AND
      // this one follows it directly: a quiet second in between forgives what came before,
      // so a client that bursts now and then is never cut for it.
      const inARow = counter !== undefined && now <= counter.resetAt + 1000;
      const over = inARow && counter.count > InternalWebSocketServer.MAX_MESSAGES_PER_SECOND;
      this.messageCounters.set(clientId, {
        count: 1,
        resetAt: now + 1000,
        strikes: over ? counter.strikes + 1 : 0,
      });
      return 'ok';
    }

    counter.count++;
    const excess = counter.count - InternalWebSocketServer.MAX_MESSAGES_PER_SECOND;
    if (excess <= 0) return 'ok';
    return {
      first: excess === 1,
      close:
        excess > InternalWebSocketServer.MAX_EXCESS_MESSAGES ||
        // Over the limit again, right after seconds that already were.
        counter.strikes + 1 >= InternalWebSocketServer.MAX_SECONDS_OVER_LIMIT,
    };
  }

  /**
   * Increment IP connection count
   */
  private incrementIpCount(ip: string): void {
    const count = this.ipConnectionCount.get(ip) || 0;
    this.ipConnectionCount.set(ip, count + 1);
  }

  /**
   * Decrement IP connection count
   */
  private decrementIpCount(ip: string): void {
    const count = this.ipConnectionCount.get(ip) || 0;
    if (count <= 1) {
      this.ipConnectionCount.delete(ip);
    } else {
      this.ipConnectionCount.set(ip, count - 1);
    }
  }
}
