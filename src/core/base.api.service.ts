import { logDeduplicator } from '../utils/logDeduplicator';
import { maskSensitiveUrl } from '../utils/url-masking';
import { hypedexerCreditMeter } from '../utils/hypedexer-credit-meter';
import { hyperliquidWeightMeter } from '../utils/hyperliquid-weight-meter';
import { HyperliquidBudgetError, hyperliquidWeightBudget } from '../utils/hyperliquid-weight-budget';

/**
 * HTTP API error with status code for granular error handling.
 */
export class HttpApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly responseBody?: string,
    public readonly retryAfter?: string
  ) {
    super(message);
    this.name = 'HttpApiError';
  }

  /** True for 429, 502, 503, 504 — transient errors worth retrying */
  get isRetryable(): boolean {
    return this.statusCode === 429 || (this.statusCode >= 502 && this.statusCode <= 504);
  }

  /** True for 429 — should use longer backoff */
  get isRateLimited(): boolean {
    return this.statusCode === 429;
  }
}

/**
 * Parse the standard HTTP `Retry-After` header value into milliseconds.
 * Accepts either delta-seconds or an HTTP-date. Returns undefined on parse failure.
 */
export function parseRetryAfterMs(value: string | undefined | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  // delta-seconds form
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }
  }

  // HTTP-date form
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return delta;
    return 0;
  }
  return undefined;
}

/**
 * Global cap on concurrent outbound HTTP requests across all API clients.
 * Native fetch has no socket limit: when an upstream slows down, dozens of
 * 30s-timeout requests (plus their retries) pile up and exhaust sockets,
 * which surfaces as "fetch failed" on every client at once.
 *
 * The wait queue is BOUNDED and each wait TIMES OUT. Previously a waiter parked
 * forever, so a burst of user-facing passthrough requests that filled all 50
 * slots would freeze the background pollers indefinitely (they park behind the
 * burst and never tick). Now a stuck acquire gives up, the caller fails fast,
 * and a poller simply skips that tick and retries — the freeze is bounded by
 * the burst, never permanent.
 */
/**
 * Default ceiling on an upstream response body, from its Content-Length.
 * Responses here top out around a couple of MB (bounded by the limit/offset
 * caps on every passthrough), except the stats-data leaderboard file, whose
 * client sets its own (`maxResponseBytes`). This only catches a pathological
 * or hostile body before it is buffered into memory. A chunked response
 * without the header is not covered, so it is a safety ceiling, not the
 * primary bound.
 */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

const MAX_CONCURRENT_OUTBOUND_REQUESTS = 50;
const OUTBOUND_ACQUIRE_TIMEOUT_MS = 15_000;
const OUTBOUND_QUEUE_MAX = 250;

export class OutboundCapacityError extends Error {
  public readonly code = 'OUTBOUND_CAPACITY';
  constructor(message = 'Outbound capacity reached') {
    super(message);
    this.name = 'OutboundCapacityError';
  }
}

interface OutboundWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  settled: boolean;
}

let activeOutboundRequests = 0;
const outboundWaitQueue: OutboundWaiter[] = [];

async function acquireOutboundSlot(): Promise<void> {
  if (activeOutboundRequests < MAX_CONCURRENT_OUTBOUND_REQUESTS) {
    activeOutboundRequests++;
    return;
  }
  if (outboundWaitQueue.length >= OUTBOUND_QUEUE_MAX) {
    throw new OutboundCapacityError();
  }
  await new Promise<void>((resolve, reject) => {
    const waiter: OutboundWaiter = {
      resolve,
      reject,
      settled: false,
      timer: setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        const idx = outboundWaitQueue.indexOf(waiter);
        if (idx !== -1) outboundWaitQueue.splice(idx, 1);
        reject(new OutboundCapacityError('Outbound slot wait timed out'));
      }, OUTBOUND_ACQUIRE_TIMEOUT_MS),
    };
    outboundWaitQueue.push(waiter);
  });
}

function releaseOutboundSlot(): void {
  // Hand the freed slot to the oldest still-waiting caller; skip any that
  // already timed out (they never took a slot, so accounting stays balanced).
  while (outboundWaitQueue.length > 0) {
    const waiter = outboundWaitQueue.shift();
    if (!waiter || waiter.settled) continue;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    // Slot handed on directly; activeOutboundRequests stays the same.
    waiter.resolve();
    return;
  }
  activeOutboundRequests--;
}

/**
 * Hyperliquid's /info API: every client of it in this backend is built on
 * `<host>/info` (api.hyperliquid.xyz, api-ui.hyperliquid.xyz, or the
 * HYPERLIQUID_API_URL / HYPERLIQUID_UI_API_URL overrides). HypeDexer's own
 * /info is an endpoint of its client, never the base URL.
 */
export function isHyperliquidInfoUrl(baseUrl: string): boolean {
  return /\/info\/?$/.test(baseUrl);
}

/** Carries what reading a response body threw out of the request's own error handling. */
class ResponseBodyError extends Error {
  constructor(public readonly cause: unknown) {
    super('response body unreadable');
    this.name = 'ResponseBodyError';
  }
}

/**
 * How long the reading of a body may take once its headers are in, when the request's own limit
 * is shorter. The request limit (30 s by default) is the wait for an answer; a large file
 * (Hyperliquid's leaderboard is about 40 MB) may take longer than that to come down, and before
 * 2026-11-11 its download had no limit at all. A body that stops half way now ends here.
 */
const BODY_TIMEOUT_MS = 120_000;

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

export abstract class BaseApiService {
    private readonly API_TIMEOUT = 30000; // 30 secondes au lieu de 5
    private readonly MAX_RETRIES = 3;
    private readonly RETRY_DELAY = 1000; // 1 seconde
    private readonly MAX_RETRY_DELAY_MS = 30_000; // absolute cap per retry
    /** Ceiling on a response body: MAX_RESPONSE_BYTES unless a client raises it. */
    protected readonly maxResponseBytes: number = MAX_RESPONSE_BYTES;
    /** Time allowed to read a body once its headers are in (never under the request's own limit). */
    protected readonly bodyTimeoutMs: number = BODY_TIMEOUT_MS;
    /**
     * Whether a 429 is retried. Not on Hyperliquid /info: its 1,200 weight a
     * minute is one budget per IP for the whole backend, so a 429 means the
     * budget is spent and every retry spends more of it, pushing the live
     * pollers into 429s too. The call fails at once; a poller skips that tick
     * and the next one runs on schedule. 5xx are still retried.
     */
    private readonly retryRateLimited: boolean;

    constructor(
      protected readonly baseUrl: string,
      protected readonly defaultHeaders: Record<string, string> = {
        'Content-Type': 'application/json'
      }
    ) {
      this.retryRateLimited = !isHyperliquidInfoUrl(baseUrl);
    }

    // Méthode principale pour les requêtes avec timeout
    protected async fetchWithTimeout<T>(
      endpoint: string,
      options: RequestInit,
      timeoutMs: number = this.API_TIMEOUT
    ): Promise<T> {
      const fullUrl = `${this.baseUrl}${endpoint}`;
      const safeUrl = maskSensitiveUrl(fullUrl);

      logDeduplicator.info('Making API request', {
        url: safeUrl,
        method: options.method,
        timeout: timeoutMs
      });

      // Hyperliquid /info: the request takes its weight before it is sent, and waits when it does not
      // fit. Before the slot, so that a read that waits holds none.
      const isHyperliquid = isHyperliquidInfoUrl(this.baseUrl);
      const ticket = isHyperliquid ? await hyperliquidWeightBudget.take(options.body) : null;
      let extraWeight: number | 'unknown' = 0;

      // Queue wait is intentionally outside the request timeout window
      try {
        await acquireOutboundSlot();
      } catch (error) {
        ticket?.settle();
        throw error;
      }

      const controller = new AbortController();
      let timeout = setTimeout(() => controller.abort(), timeoutMs);
      // Hyperliquid /info spends weight from the IP's 1,200 a minute: count
      // each request sent, whatever the answer.
      const hyperliquidType = isHyperliquid ? hyperliquidWeightMeter.record(options.body) : undefined;

      try {
        const response = await fetch(fullUrl, {
          ...options,
          signal: controller.signal,
          headers: {
            ...this.defaultHeaders,
            ...options.headers,
          },
        });

        if (!response.ok) {
          const body = await response.text();
          const retryAfter = response.headers.get('retry-after') ?? undefined;
          // Keep the response body off the error message to avoid leaking
          // upstream content into logs / client-visible errors. It remains
          // accessible on err.responseBody for internal debugging.
          throw new HttpApiError(
            `API error: ${response.status} ${response.statusText} ${safeUrl}`,
            response.status,
            body,
            retryAfter
          );
        }

        // Answered: its rows are charged, even if the body is never read. The count follows below.
        extraWeight = 'unknown';

        logDeduplicator.info('API request successful', {
          url: safeUrl,
          status: response.status
        });

        // HypeDexer bills each successful call; nothing else sends this header.
        const billed = response.headers.get('x-credit-cost');
        hypedexerCreditMeter.record(fullUrl, billed, response.headers.get('x-credit-balance'));
        const credits = billed === null || billed === '' ? NaN : Number(billed);
        if (Number.isFinite(credits) && credits > 0) this.onBilled(credits);

        this.onHeaders(response.headers);

        // Refuse an oversized body before buffering it into memory (defence in
        // depth: the param caps already bound every legit response).
        const contentLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(contentLength) && contentLength > this.maxResponseBytes) {
          // Free the connection rather than leave the unread body on it.
          void response.body?.cancel().catch(() => undefined);
          throw new HttpApiError(
            `Upstream response too large (${contentLength} bytes) ${safeUrl}`,
            502,
            '',
            undefined
          );
        }

        // Awaited here, inside the try: a time limit and the outbound slot then cover the
        // reading of the body. Returned as a promise, the `finally` below ran first, and an
        // answer whose body stopped half way was waited for with no limit at all. The answer
        // came within the request's limit; the body gets its own, so that a large file that
        // takes longer than that to come down is still read.
        clearTimeout(timeout);
        timeout = setTimeout(() => controller.abort(), Math.max(timeoutMs, this.bodyTimeoutMs));
        let data: T;
        try {
          data = (await response.json()) as T;
        } catch (bodyError) {
          throw new ResponseBodyError(bodyError);
        }
        if (hyperliquidType !== undefined) extraWeight = hyperliquidWeightMeter.recordItems(hyperliquidType, data);
        return data;
      } catch (error) {
        // Cut by our own time limit after it was sent: Hyperliquid may have answered, and charged its rows.
        if (isAbort(error)) extraWeight = 'unknown';
        // A body that does not read: the error it gave before (the caller's, unlogged and
        // unwrapped), except the abort of the time limit, which is a timeout like any other.
        if (error instanceof ResponseBodyError) {
          if (isAbort(error.cause)) {
            logDeduplicator.error('API request failed', { url: safeUrl, error: 'Request timeout while reading the body' });
            throw new Error('Request timeout');
          }
          throw error.cause;
        }

        logDeduplicator.error('API request failed', {
          url: safeUrl,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined
        });

        if (error instanceof HttpApiError) {
          throw error;
        }
        if (error instanceof Error) {
          if (error.name === 'AbortError') {
            throw new Error('Request timeout');
          }
          throw new Error(`API request failed: ${error.message}`);
        }
        throw error;
      } finally {
        clearTimeout(timeout);
        ticket?.settle(extraWeight);
        releaseOutboundSlot();
      }
    }

    /**
     * Called with what the upstream billed for the call that just answered (its `x-credit-cost`
     * header), for a client that keeps a budget in that unit. Nothing by default.
     */
    protected onBilled(_credits: number): void {
      // no budget to count against
    }

    /** Called with the headers of an answered call, for a client that needs the time a file was written. Nothing by default. */
    protected onHeaders(_headers: Headers): void {
      // nothing to keep
    }

    // Méthode pour gérer les retries
    protected async withRetry<T>(
      operation: () => Promise<T>,
      customRetries?: number,
      customDelay?: number
    ): Promise<T> {
      const maxRetries = customRetries ?? this.MAX_RETRIES;
      const delay = customDelay ?? this.RETRY_DELAY;
      let lastError: Error;

      for (let i = 0; i < maxRetries; i++) {
        try {
          return await operation();
        } catch (error) {
          lastError = error as Error;

          // The weight of the minute is spent: trying again would only queue again.
          if (error instanceof HyperliquidBudgetError) throw error;
          // Don't retry non-retryable HTTP errors (4xx except 429)
          if (error instanceof HttpApiError && !error.isRetryable) {
            throw error;
          }
          if (error instanceof HttpApiError && error.isRateLimited && !this.retryRateLimited) {
            throw error;
          }

          if (i < maxRetries - 1) {
            // Use longer backoff for rate limiting
            const backoffMultiplier = (error instanceof HttpApiError && error.isRateLimited) ? 3 : 1;
            let retryDelay = delay * (i + 1) * backoffMultiplier;

            // Honor Retry-After when present on 429/503 responses.
            if (error instanceof HttpApiError && (error.statusCode === 429 || error.statusCode === 503)) {
              const retryAfterMs = parseRetryAfterMs(error.retryAfter);
              if (retryAfterMs !== undefined) {
                retryDelay = retryAfterMs;
              }
            }

            // Add ±25% jitter to avoid thundering herd.
            const jitterFactor = 1 + (Math.random() * 0.5 - 0.25);
            retryDelay = Math.round(retryDelay * jitterFactor);

            // Absolute cap per retry (30s) and a sensible floor.
            if (retryDelay > this.MAX_RETRY_DELAY_MS) retryDelay = this.MAX_RETRY_DELAY_MS;
            if (retryDelay < 0) retryDelay = 0;

            logDeduplicator.warn('API request retry', {
              attempt: i + 1,
              maxRetries,
              service: this.constructor.name,
              statusCode: error instanceof HttpApiError ? error.statusCode : undefined,
              retryDelay,
              error: error instanceof Error ? error.message : String(error),
            });
            await this.delay(retryDelay);
          }
        }
      }

      throw lastError!;
    }

    // Méthodes HTTP principales
    public async post<T>(endpoint: string, body: Record<string, unknown>): Promise<T> {
      return this.withRetry(() =>
        this.fetchWithTimeout<T>(endpoint, {
          method: 'POST',
          body: JSON.stringify(body),
        })
      );
    }

    public async get<T>(endpoint: string): Promise<T> {
      return this.withRetry(() =>
        this.fetchWithTimeout<T>(endpoint, {
          method: 'GET',
        })
      );
    }

    /**
     * GET without `withRetry` — avoids multiplying long waits when upstream is slow.
     * Use for indexer leaf routes that can exceed the default timeout (e.g. per-builder stats).
     */
    protected async getSingleAttempt<T>(endpoint: string, timeoutMs: number = this.API_TIMEOUT): Promise<T> {
      return this.fetchWithTimeout<T>(endpoint, { method: 'GET' }, timeoutMs);
    }

    // Utilitaires
    private delay(ms: number): Promise<void> {
      return new Promise(resolve => setTimeout(resolve, ms));
    }

    public handleError(error: unknown): never {
      if (error instanceof Error) {
        throw new Error(`${this.constructor.name} error: ${error.message}`);
      }
      throw new Error(`${this.constructor.name} unknown error`);
    }
  }
