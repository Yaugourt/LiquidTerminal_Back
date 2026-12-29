import { CircuitBreakerService } from '../../../../core/circuit.breaker.service';
import { HttpApiError, parseRetryAfterMs } from '../../../../core/base.api.service';
import { logDeduplicator } from '../../../../utils/logDeduplicator';
import { GasAuctionResponse } from '../../../../types/auction.types';
import { ClearinghouseState } from '../../../../types/positioning.types';
import { SpotContext } from '../../../../types/market.types';
import { ValidatorSummary } from '../../../../types/staking.types';
import type { AllPerpMetas } from '../../../../utils/twap-enrichment.util';
import type { LedgerUpdate } from '../../../../services/revenue/reserve-yield.ledger';
import type { Candle, CandleInterval } from '../candles/candles.client';
import { HYPEDEXER_API_URL, hypedexerJsonHeaders } from '../shared/hypedexer-api.config';
import { HypeDexerBaseClient } from '../shared/hypedexer-base.client';

/** Most calls this process keeps in flight on HypeDexer's /info for its background reads. */
export const INFO_MAX_IN_FLIGHT = 6;
/**
 * Most requests a second this process starts on HypeDexer's /info, whatever the
 * callers: the cap above bounds the calls in flight, not the rate (4 positioning
 * workers at 100-150 ms a call send 27-40 a second), and the burst limit
 * (~25-30 requests/s) is shared with the user-facing routes, the TWAP and HIP-4
 * pollers and the portfolio-margin scan.
 */
export const INFO_MAX_PER_SECOND = 10;
export const INFO_MIN_SPACING_MS = 1000 / INFO_MAX_PER_SECOND;
/**
 * HypeDexer answers a userNonFundingLedgerUpdates with 500 rows at most, the
 * newest ones (Hyperliquid: the oldest 2,000 from startTime). An answer this
 * long may have lost its oldest rows.
 */
export const INFO_LEDGER_MAX_ROWS = 500;
/** Callers waiting for one of those slots; past this a call fails at once (the caller falls back). */
const INFO_QUEUE_MAX = 200;
const INFO_QUEUE_WAIT_MS = 15_000;
const INFO_TIMEOUT_MS = 10_000;
/** `tpslBook` takes up to tens of seconds on a major coin, and the provider cuts it at about 30 s (its docs, 2026-12-29). */
const INFO_TPSL_TIMEOUT_MS = 35_000;
/** A 429 is retried twice at most, after the Retry-After it carries (HypeDexer sends seconds), capped. */
const INFO_MAX_429_RETRIES = 2;
const INFO_RETRY_AFTER_CAP_MS = 5_000;
const INFO_RETRY_AFTER_FLOOR_MS = 500;
const INFO_RETRY_AFTER_DEFAULT_MS = 1_000;

/** `spotClearinghouseState`, the fields read here. */
export interface SpotClearinghouseState {
  balances?: { coin: string; token: number; total: string }[];
}

/** One slot of the process-wide cap; resolves when the caller may send. */
interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

let inFlight = 0;
const waiters: Waiter[] = [];

function acquireSlot(): Promise<void> {
  if (inFlight < INFO_MAX_IN_FLIGHT) {
    inFlight += 1;
    return Promise.resolve();
  }
  if (waiters.length >= INFO_QUEUE_MAX) {
    return Promise.reject(new Error('HypeDexer /info queue is full'));
  }
  return new Promise<void>((resolve, reject) => {
    const waiter: Waiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        reject(new Error('HypeDexer /info slot wait timed out'));
      }, INFO_QUEUE_WAIT_MS),
    };
    waiters.push(waiter);
  });
}

function releaseSlot(): void {
  const next = waiters.shift();
  if (next) {
    // The slot goes straight to the oldest waiter: `inFlight` stays as it is.
    clearTimeout(next.timer);
    next.resolve();
    return;
  }
  inFlight -= 1;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * How long a 429 asks to wait: its Retry-After (seconds or HTTP-date), between
 * INFO_RETRY_AFTER_FLOOR_MS and INFO_RETRY_AFTER_CAP_MS; a second when absent.
 */
function retryAfterMs(error: HttpApiError): number {
  const ms = parseRetryAfterMs(error.retryAfter) ?? INFO_RETRY_AFTER_DEFAULT_MS;
  return Math.min(Math.max(ms, INFO_RETRY_AFTER_FLOOR_MS), INFO_RETRY_AFTER_CAP_MS);
}

let minSpacingMs = INFO_MIN_SPACING_MS;
/** performance.now() before which no further request may start. */
let nextSendAt = 0;

/**
 * Waits for this call's turn: request starts are at least `minSpacingMs` apart,
 * for every caller. The turn is reserved at once (first come, first served); a
 * backlog longer than the queue wait rejects, so the caller falls back instead
 * of waiting for ever.
 */
async function paceSend(): Promise<void> {
  const now = performance.now();
  const at = Math.max(now, nextSendAt);
  if (at - now > INFO_QUEUE_WAIT_MS) throw new Error('HypeDexer /info rate bound backlog is too long');
  nextSendAt = at + minSpacingMs;
  if (at > now) await sleep(at - now);
}

/** Test helper: forget the turns reserved so far and set the spacing (default: the production one). */
export function resetInfoPacing(spacingMs: number = INFO_MIN_SPACING_MS): void {
  minSpacingMs = spacingMs;
  nextSendAt = 0;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Rows in the order Hyperliquid itself answers: oldest first, ties broken by hash. */
export function sortLedgerAscending(rows: LedgerUpdate[]): LedgerUpdate[] {
  return [...rows].sort((a, b) => {
    if (a.time !== b.time) return a.time - b.time;
    if (a.hash === b.hash) return 0;
    return a.hash < b.hash ? -1 : 1;
  });
}

/**
 * HypeDexer's unified `/info` endpoint: Hyperliquid's own request bodies,
 * answered from the indexer for 3 credits a call (6 for validatorSummaries) and
 * no Hyperliquid weight.
 * Only the types it answers identically are exposed here (probed 2026-10-30):
 * spotDeployState, clearinghouseState, spotClearinghouseState,
 * userNonFundingLedgerUpdates (newest first there, oldest first on
 * Hyperliquid; sorted back here), allPerpMetas, perpDexs, spotMeta,
 * candleSnapshot (Hyperliquid's format, built from the indexer's own fills, so
 * a candle can differ from Hyperliquid's by a trade; 2 credits + 1 per 10
 * candles, an empty answer 2: measured 2026-12-06, 168 candles = 19), and,
 * measured 2026-12-08 at 3 credits a call with Hyperliquid's own keys, perpDexStatus,
 * delegatorSummary, perpDeployAuctionStatus and l2Book (with `nSigFigs` and
 * `mantissa`), and
 * validatorSummaries (checked 2026-12-08: same 35 rows and keys; only the
 * live nRecentBlocks counter differed between two reads a second apart). Not
 * for metaAndAssetCtxs (marks ~30 s old) nor allMids (another coin set); the
 * types it refuses (400) stay on Hyperliquid.
 *
 * For background reads, which keep Hyperliquid as their fallback:
 * - the calls in flight are capped process-wide (INFO_MAX_IN_FLIGHT) and their
 *   starts are paced to INFO_MAX_PER_SECOND, since the burst limit (~25-30
 *   requests/s) is shared with every HypeDexer caller;
 * - a 429 waits its Retry-After (500 ms to 5 s) and is retried twice at most;
 *   the slot is free during the wait;
 * - circuit breaker id: `hypedexer-info`.
 * Not charged to a caller's upstream budget: these are shared, cadence-driven
 * reads, and a refusal of one visitor must not degrade them for everyone.
 */
export class HypeDexerInfoClient extends HypeDexerBaseClient {
  private static instance: HypeDexerInfoClient;
  private readonly circuitBreaker = CircuitBreakerService.getInstance('hypedexer-info');

  private constructor() {
    super(HYPEDEXER_API_URL, hypedexerJsonHeaders);
  }

  public static getInstance(): HypeDexerInfoClient {
    if (!HypeDexerInfoClient.instance) HypeDexerInfoClient.instance = new HypeDexerInfoClient();
    return HypeDexerInfoClient.instance;
  }

  /** POST /info with a Hyperliquid body, behind the breaker, the in-flight cap and the 429 wait. */
  public info<T>(body: Record<string, unknown>): Promise<T> {
    return this.circuitBreaker.execute(() => this.send<T>(body));
  }

  private async send<T>(body: Record<string, unknown>, timeoutMs = INFO_TIMEOUT_MS): Promise<T> {
    const payload = JSON.stringify(body);
    for (let attempt = 0; ; attempt += 1) {
      await acquireSlot();
      let waitMs = 0;
      try {
        await paceSend();
        return await this.fetchWithTimeout<T>('/info', { method: 'POST', body: payload }, timeoutMs);
      } catch (error) {
        if (!(error instanceof HttpApiError) || !error.isRateLimited || attempt >= INFO_MAX_429_RETRIES) throw error;
        waitMs = retryAfterMs(error);
      } finally {
        releaseSlot();
      }
      logDeduplicator.warn('HypeDexer /info rate limited, waiting', { type: String(body.type), waitMs, attempt: attempt + 1 });
      await sleep(waitMs);
    }
  }

  public async spotDeployState(user: string): Promise<GasAuctionResponse> {
    const data = await this.info<unknown>({ type: 'spotDeployState', user });
    if (!isObject(data) || !Array.isArray(data.states)) throw new Error('Unexpected spotDeployState payload');
    return data as unknown as GasAuctionResponse;
  }

  public async clearinghouseState(user: string): Promise<ClearinghouseState> {
    const data = await this.info<unknown>({ type: 'clearinghouseState', user });
    if (!isObject(data)) throw new Error('Unexpected clearinghouseState payload');
    return data as ClearinghouseState;
  }

  public async spotClearinghouseState(user: string): Promise<SpotClearinghouseState> {
    const data = await this.info<unknown>({ type: 'spotClearinghouseState', user });
    if (!isObject(data) || !Array.isArray(data.balances)) throw new Error('Unexpected spotClearinghouseState payload');
    return data as SpotClearinghouseState;
  }

  /**
   * The ledger rows from `startTime`, oldest first (Hyperliquid's order). A
   * result of INFO_LEDGER_MAX_ROWS rows or more may be cut: the caller decides.
   */
  public async userNonFundingLedgerUpdates(user: string, startTime: number): Promise<LedgerUpdate[]> {
    const data = await this.info<unknown>({ type: 'userNonFundingLedgerUpdates', user, startTime });
    if (!Array.isArray(data)) throw new Error('Unexpected userNonFundingLedgerUpdates payload');
    return sortLedgerAscending(data as LedgerUpdate[]);
  }

  public async allPerpMetas(): Promise<AllPerpMetas> {
    const data = await this.info<unknown>({ type: 'allPerpMetas' });
    if (!Array.isArray(data)) throw new Error('Unexpected allPerpMetas payload');
    return data as AllPerpMetas;
  }

  public async perpDexs(): Promise<Array<Record<string, unknown> | null>> {
    const data = await this.info<unknown>({ type: 'perpDexs' });
    if (!Array.isArray(data)) throw new Error('Unexpected perpDexs payload');
    return data as Array<Record<string, unknown> | null>;
  }

  /**
   * The markets at their open interest cap on one DEX, the main one without
   * `dex` (a HIP-3 id as `xyz:AAPL`). Measured 2026-12-06: 3 credits for 9
   * names, 2 for an empty list (2 + 1 per 10 rows).
   */
  public async perpsAtOpenInterestCap(dex?: string): Promise<unknown> {
    const data = await this.info<unknown>(dex === undefined ? { type: 'perpsAtOpenInterestCap' } : { type: 'perpsAtOpenInterestCap', dex });
    if (!Array.isArray(data)) throw new Error('Unexpected perpsAtOpenInterestCap payload');
    return data;
  }

  /**
   * The ceilings of one HIP-3 DEX: its total open interest cap, its transfer cap and the cap of each of its markets
   * (`{totalOiCap, oiSzCapPerPerp, maxTransferNtl, coinToOiCap}`, Hyperliquid's own answer). The relay answers it with
   * Hyperliquid's own four keys and bills 3 credits a call whatever the number of markets (measured 2026-12-08 on `xyz`,
   * 147 markets, and `io`, 22). The caller still checks the shape and reads Hyperliquid when it does not fit.
   */
  public async perpDexLimits(dex: string): Promise<unknown> {
    const data = await this.info<unknown>({ type: 'perpDexLimits', dex });
    if (!isObject(data)) throw new Error('Unexpected perpDexLimits payload');
    return data;
  }

  /**
   * The net deposit of one HIP-3 DEX, `{ totalNetDeposit }` (Hyperliquid's own answer: the same key and value to the last
   * digits that move, 3 credits a call, measured 2026-12-08 on `xyz`). The caller checks the shape.
   */
  public async perpDexStatus(dex: string): Promise<unknown> {
    const data = await this.info<unknown>({ type: 'perpDexStatus', dex });
    if (!isObject(data)) throw new Error('Unexpected perpDexStatus payload');
    return data;
  }

  /** The staking summary of one address (a DEX deployer), Hyperliquid's own four keys (3 credits a call, measured 2026-12-08). The caller checks the shape. */
  public async delegatorSummary(user: string): Promise<unknown> {
    const data = await this.info<unknown>({ type: 'delegatorSummary', user });
    if (!isObject(data)) throw new Error('Unexpected delegatorSummary payload');
    return data;
  }

  /** The HIP-3 deploy auction, Hyperliquid's own five keys (3 credits a call, measured 2026-12-08). The caller checks the shape. */
  public async perpDeployAuctionStatus(): Promise<unknown> {
    const data = await this.info<unknown>({ type: 'perpDeployAuctionStatus' });
    if (!isObject(data)) throw new Error('Unexpected perpDeployAuctionStatus payload');
    return data;
  }

  /**
   * The 20 best levels a side of one market, with `nSigFigs` and `mantissa` for an aggregated book (a HIP-3 market as
   * `dex:COIN`). Measured 2026-12-08: the relay honours both, answers the same levels and reach as Hyperliquid, a book under
   * about a second old, 3 credits a call, and none of Hyperliquid's `spread` key (nothing here reads it). The caller parses
   * the book.
   */
  public async l2Book(coin: string, grain: { nSigFigs?: number; mantissa?: number } = {}): Promise<unknown> {
    const data = await this.info<unknown>({ type: 'l2Book', coin, ...grain });
    if (!isObject(data) || !Array.isArray(data.levels)) throw new Error('Unexpected l2Book payload');
    return data;
  }

  /**
   * The funding payments of one market from `startTime` (to `endTime` when given), as Hyperliquid's `fundingHistory`
   * answers them: `[{ coin, fundingRate, premium, time }]`. Used for native markets only: the relay answers a HIP-3
   * market with an empty list (measured in November, DI-03). The price of a call is the rule applied (3 credits for a
   * relayed `/info` call), not measured for this type; the caller checks the rows and reads Hyperliquid when they do not fit.
   */
  public async fundingHistory(coin: string, startTime: number, endTime?: number): Promise<unknown[]> {
    const data = await this.info<unknown>({ type: 'fundingHistory', coin, startTime, ...(endTime === undefined ? {} : { endTime }) });
    if (!Array.isArray(data)) throw new Error('Unexpected fundingHistory payload');
    return data;
  }

  /**
   * The open interest samples of one market, about one every 30 seconds: `{ coin, history: [{ time, openInterest,
   * dayNtlVlm, funding, premium, markPx }] }`, the NEWEST `limit` samples of the window, oldest first within the answer.
   * `openInterest` is in the market's own unit (the dollar value is that times `markPx`); a row of all zeros is an
   * artefact of the source. Measured 2026-12-08: 3 credits a call whatever the number of rows (up to the maximum
   * `limit` of 10,000, about 1.1 MB), no interval parameter. A HIP-3 market is `dex:TICKER`.
   *
   * Not behind the `hypedexer-info` breaker: this is a bulk read with no Hyperliquid fallback (Hyperliquid has no open
   * interest history), made once at start; its failures must not switch off the relay the cadence reads share. It still
   * goes through the in-flight cap, the pacing and the 429 wait. The caller checks the shape.
   */
  public async openInterestHistory(coin: string, startTime: number, endTime: number, limit: number): Promise<unknown> {
    const data = await this.send<unknown>({ type: 'openInterestHistory', coin, startTime, endTime, limit });
    if (!isObject(data) || !Array.isArray(data.history)) throw new Error('Unexpected openInterestHistory payload');
    return data;
  }

  /**
   * The untriggered trigger orders of one market placed in the last `lookbackDays` (1 to 365), summed by price and side:
   * `{ coin, levels: [...] }`. PAID, by the number of levels, and the request has no limit on it. Request and shape from
   * the provider's docs (2026-12-29), never called; `services/perps/perps.stop-book.ts` checks the shape. Not behind the `hypedexer-info` breaker: its failures must not
   * switch off the relay the cadence reads share.
   */
  public tpslBook(coin: string, lookbackDays: number): Promise<unknown> {
    return this.send<unknown>({ type: 'tpslBook', coin, lookbackDays }, INFO_TPSL_TIMEOUT_MS);
  }

  /**
   * The candles of `coin` whose open time is within [startTime, endTime], oldest
   * first (a HIP-3 market as `dex:TICKER`). An empty list means the indexer has
   * none for that coin, not that the call failed.
   */
  public async candleSnapshot(coin: string, interval: CandleInterval, startTime: number, endTime: number): Promise<Candle[]> {
    const data = await this.info<unknown>({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } });
    if (!Array.isArray(data)) throw new Error('Unexpected candleSnapshot payload');
    return data as Candle[];
  }

  /**
   * Every validator, as Hyperliquid's `validatorSummaries` answers it. An empty
   * list is refused too: Hyperliquid always has validators, and an empty
   * answer would replace the last good copy of the validators in Redis.
   */
  public async validatorSummaries(): Promise<ValidatorSummary[]> {
    const data = await this.info<unknown>({ type: 'validatorSummaries' });
    if (!Array.isArray(data) || data.length === 0 || !data.every((row) => isObject(row) && typeof row.validator === 'string')) {
      throw new Error('Unexpected validatorSummaries payload');
    }
    return data as ValidatorSummary[];
  }

  public async spotMeta(): Promise<SpotContext> {
    const data = await this.info<unknown>({ type: 'spotMeta' });
    if (!isObject(data) || !Array.isArray(data.tokens) || !Array.isArray(data.universe)) {
      throw new Error('Unexpected spotMeta payload');
    }
    return data as unknown as SpotContext;
  }
}

/** Reads currently on Hyperliquid because the proxy failed: one warning per outage, one line when it ends. */
const readsOnFallback = new Set<string>();

/**
 * One background read through HypeDexer's /info, Hyperliquid direct when the
 * proxy fails (error, breaker open, bad payload). The fallback is logged once
 * per outage of `read`, not once per call.
 */
export async function viaInfoProxy<T>(read: string, proxy: () => Promise<T>, direct: () => Promise<T>): Promise<T> {
  try {
    const data = await proxy();
    if (readsOnFallback.delete(read)) {
      logDeduplicator.info('HypeDexer /info proxy is back, no longer reading from Hyperliquid', { read });
    }
    return data;
  } catch (error) {
    if (!readsOnFallback.has(read)) {
      readsOnFallback.add(read);
      logDeduplicator.warn('HypeDexer /info proxy failed, reading from Hyperliquid until it is back', {
        read,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return direct();
  }
}

/** Test helper: forget the outages in progress. */
export function resetInfoProxyOutages(): void {
  readsOnFallback.clear();
}
