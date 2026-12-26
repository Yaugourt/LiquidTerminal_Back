import {
  PERPS_CAPS_EVERY_MS,
  PERPS_CAPS_KEY,
  PERPS_CAPS_LOCK,
  PERPS_CAPS_REDIS_TTL_S,
  PERPS_CATEGORIES_EVERY_MS,
  PERPS_CATEGORIES_KEY,
  PERPS_CATEGORIES_LOCK,
  PERPS_CATEGORIES_REDIS_TTL_S,
  PERPS_LIMITS_EVERY_MS,
  PERPS_LIMITS_KEY,
  PERPS_LIMITS_LOCK,
  PERPS_LIMITS_REDIS_TTL_S,
  PERPS_REFERENCE_LOCK_TTL_S,
} from '../../constants/perps.cache';
import {
  capsCopySchema,
  categoriesCopySchema,
  limitsCopySchema,
  type CapsCopy,
  type CategoriesCopy,
  type LimitsCopy,
  type ReferenceSource,
} from '../../contracts/perps/reference';
import { HypeDexerInfoClient, viaInfoProxy } from '../../clients/hypedexer/rest/info/info.client';
import { HyperliquidReferenceClient } from '../../clients/hyperliquid/perp/perp.reference.client';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { redisService } from '../../core/redis.service';
import { withDistributedLock } from '../../utils/distributedLock';
import { enabledUnlessFalseEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { mergeCapsPass, mergeLimitsPass, parseAtCap, parseCategories, parseDexLimitsWithSizeCap, parsePerpDexs, type DexLimits } from './perps.reference';
import { NATIVE_DEX } from './perps.rows';

/** How often a loop looks at whether its copy is due: a failed pass is tried again within about this long. */
export const REFERENCE_TICK_MS = 60_000;
/** A failed pass (both sources down) is not tried again for this long. */
export const REFERENCE_FAILED_RETRY_MS = 2 * 60_000;
/** A pass that waits for Hyperliquid weight to have room looks again after this long. */
export const REFERENCE_DEFERRED_RETRY_MS = 60_000;

/**
 * Thrown by a reader that would spend Hyperliquid weight while the minute is
 * over `HL_FAST_POLL_MAX_WEIGHT` (BK-L-28). Not a failure: the pass waits for
 * the next tick. These reads are background data and give way to the live pollers.
 */
export class ReferenceDeferred extends Error {
  constructor() {
    super('Hyperliquid weight has no room, the read is deferred');
    this.name = 'ReferenceDeferred';
  }
}

/** What a loop is made of: where it keeps its copy, how often, and how one pass reads it. */
export interface ReferenceLoopConfig<T> {
  /** What a log line calls the loop. */
  name: string;
  redisKey: string;
  lockKey: string;
  everyMs: number;
  /**
   * The age a copy is due at when that is not always `everyMs`: the HIP-3 auction is read faster around the end of
   * a slot. A tick still happens once a minute, so a value under 60 s means "at the next tick".
   */
  everyMsOf?: (copy: T, now: number) => number;
  redisTtlS: number;
  /** The copy as stored; null when it is not what this version writes. */
  parse: (raw: unknown) => T | null;
  /** When the copy was read, epoch ms: its age decides whether a pass is due. */
  readAtOf: (copy: T) => number;
  /** One pass, from the previous copy; throws when nothing could be read. */
  read: (previous: T | null, now: number) => Promise<T>;
}

/** What a loop leans on. Every one has a default; the tests give fakes. */
export interface ReferenceLoopDeps {
  store: { get(key: string): Promise<string | null>; set(key: string, value: string, ttlS: number): Promise<void> };
  lock: (key: string, ttlS: number, run: () => Promise<void>, options: { renew: boolean }) => Promise<boolean>;
  now: () => number;
}

const defaultDeps = (): ReferenceLoopDeps => ({
  store: { get: (key) => redisService.get(key), set: (key, value, ttlS) => redisService.set(key, value, ttlS) },
  lock: withDistributedLock,
  now: Date.now,
});

/**
 * One reference copy kept up to date by a scheduler-owned loop.
 *
 * - Every minute it asks whether the copy is due (older than `everyMs`). Most
 *   ticks end there, on this process's own copy, with no lock and no Redis read.
 * - A due copy is looked for in Redis first (another instance may have read it
 *   a moment ago), then read under a renewed distributed lock: one writer
 *   across instances.
 * - A pass that fails keeps the last copy, in Redis and in memory, and is tried
 *   again after two minutes; one warning per outage and one line when it ends.
 * - Never started by a request: the routes read the copy (`PerpsReferenceReader`).
 */
export class ReferenceLoop<T> {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  /** This process's last copy, used when Redis cannot give a newer one. */
  private memory: T | null = null;
  private retryAt = 0;
  private failing = false;

  constructor(
    private readonly config: ReferenceLoopConfig<T>,
    private readonly deps: ReferenceLoopDeps = defaultDeps()
  ) {}

  public start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), REFERENCE_TICK_MS);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at whether a pass is due. Public for the tests; never throws. */
  public async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (this.fresh()) return;
      await this.load();
      if (this.fresh() || this.deps.now() < this.retryAt) return;
      await this.deps.lock(this.config.lockKey, PERPS_REFERENCE_LOCK_TTL_S, () => this.pass(), { renew: true });
    } catch (error) {
      logDeduplicator.error('Perps reference: a pass failed', { read: this.config.name, error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.running = false;
    }
  }

  private fresh(): boolean {
    if (this.memory === null) return false;
    const now = this.deps.now();
    return now - this.config.readAtOf(this.memory) < (this.config.everyMsOf?.(this.memory, now) ?? this.config.everyMs);
  }

  /** Takes the copy in Redis when it is newer than this process's. */
  private async load(): Promise<void> {
    try {
      const raw = await this.deps.store.get(this.config.redisKey);
      const stored = raw ? this.config.parse(JSON.parse(raw)) : null;
      if (stored && (!this.memory || this.config.readAtOf(stored) >= this.config.readAtOf(this.memory))) this.memory = stored;
    } catch {
      // Redis cannot be read, or holds something else: this process's own copy stands.
    }
  }

  private async pass(): Promise<void> {
    // Another instance may have written while this one waited for the lock.
    await this.load();
    if (this.fresh()) return;
    const startedAt = this.deps.now();
    try {
      const copy = await this.config.read(this.memory, startedAt);
      this.memory = copy;
      await this.deps.store.set(this.config.redisKey, JSON.stringify(copy), this.config.redisTtlS);
      if (this.failing) {
        this.failing = false;
        logDeduplicator.info('Perps reference: read again, the copy is renewed', { read: this.config.name });
      }
    } catch (error) {
      if (error instanceof ReferenceDeferred) {
        this.retryAt = this.deps.now() + REFERENCE_DEFERRED_RETRY_MS;
        return;
      }
      this.retryAt = this.deps.now() + REFERENCE_FAILED_RETRY_MS;
      if (!this.failing) {
        this.failing = true;
        logDeduplicator.warn('Perps reference: the read failed, the last copy is kept until it works again', {
          read: this.config.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

interface ProviderReads {
  perpDexs(): Promise<unknown>;
  perpsAtOpenInterestCap(dex?: string): Promise<unknown>;
  perpDexLimits(dex: string): Promise<unknown>;
}
interface HyperliquidReads extends ProviderReads {
  perpCategories(): Promise<unknown>;
}

/** An answer with the source that gave it. */
export interface Sourced<A> {
  answer: A;
  source: ReferenceSource;
}

/**
 * THE way a background loop reads through the data indexer's `/info` relay first (the one the spot deploy state, the
 * positioning cohort and the DEX ceilings already used, now shared by the HIP-3 registry and auction loops and the
 * Liquidity books): `viaInfoProxy` tries the relay (behind the `hypedexer-info` breaker: after repeated failures it
 * answers at once, so a relay that keeps failing costs no timeout per read) and, when the relay fails (error, timeout,
 * refusal, or an answer `fromRelay` rejects as the wrong shape: parse inside it), reads Hyperliquid for that same read.
 * Hyperliquid is only asked while its weight has room (BK-L-28): else the read is deferred, never forced. A relay read is
 * never gated, since it spends no Hyperliquid weight. With no `fromRelay` (the loop's `..._SOURCE=hyperliquid`) the read
 * is Hyperliquid's alone, gated the same way, which is what the loop did before the relay.
 */
export function relayFirstRead(hasRoom: () => boolean) {
  const fromHyperliquidGated = async <A>(fromHyperliquid: () => Promise<A>): Promise<Sourced<A>> => {
    if (!hasRoom()) throw new ReferenceDeferred();
    return { answer: await fromHyperliquid(), source: 'hyperliquid' };
  };
  return <A>(name: string, fromRelay: (() => Promise<A>) | null, fromHyperliquid: () => Promise<A>): Promise<Sourced<A>> =>
    fromRelay === null
      ? fromHyperliquidGated(fromHyperliquid)
      : viaInfoProxy<Sourced<A>>(
          name,
          async () => ({ answer: await fromRelay(), source: 'hypedexer' }),
          () => fromHyperliquidGated(fromHyperliquid)
        );
}

/** The same read, noting in `sources` who answered. */
function sourcedRead(sources: Set<ReferenceSource>, hasRoom: () => boolean) {
  const read = relayFirstRead(hasRoom);
  return async <A>(name: string, fromProvider: () => Promise<A>, fromHyperliquid: () => Promise<A>): Promise<A> => {
    const { answer, source } = await read(name, fromProvider, fromHyperliquid);
    sources.add(source);
    return answer;
  };
}

/**
 * The caps pass. Through the data indexer's `/info` relay first (it answers
 * `perpDexs` and `perpsAtOpenInterestCap`, same shape, measured 2026-12-06),
 * Hyperliquid when the relay fails; one warning per outage (`viaInfoProxy`).
 * `perpDexs` is one call for every DEX; the at-cap list is one call per DEX
 * that has caps (and the main one). A list that cannot be read keeps its
 * previous version (`mergeCapsPass`); `perpDexs` failing fails the pass.
 */
export function capsReader(
  provider: ProviderReads = HypeDexerInfoClient.getInstance(),
  hyperliquid: HyperliquidReads = HyperliquidReferenceClient.getInstance(),
  hasRoom: () => boolean = hyperliquidHasRoom
): ReferenceLoopConfig<CapsCopy>['read'] {
  return async (previous, now) => {
    const sources = new Set<ReferenceSource>();
    const read = sourcedRead(sources, hasRoom);
    const dexes = parsePerpDexs(await read('perpDexs', () => provider.perpDexs(), () => hyperliquid.perpDexs()));
    const wanted = [NATIVE_DEX, ...Object.keys(dexes).filter((dex) => Object.keys(dexes[dex].caps).length > 0)];
    // Every wanted list starts as "not read": the ones a deferred pass never reaches keep their previous version.
    const atCap: Record<string, string[] | null> = Object.fromEntries(wanted.map((dex) => [dex, null]));
    for (const dex of wanted) {
      const arg = dex === NATIVE_DEX ? undefined : dex;
      try {
        atCap[dex] = parseAtCap(
          await read('perpsAtOpenInterestCap', () => provider.perpsAtOpenInterestCap(arg), () => hyperliquid.perpsAtOpenInterestCap(arg)),
          dex
        );
      } catch (error) {
        // The list keeps its previous version; Hyperliquid having no room ends the pass early, the rest wait for the next one.
        if (error instanceof ReferenceDeferred) break;
      }
    }
    return mergeCapsPass(previous, { at: now, dexes, atCap, sources: [...sources] });
  };
}

/** The DEX the caps copy lists with at least one cap, from Redis; null when there is no caps copy yet. */
async function dexesWithCaps(): Promise<string[] | null> {
  const raw = await redisService.get(PERPS_CAPS_KEY);
  const parsed = raw ? capsCopySchema.safeParse(JSON.parse(raw)) : null;
  return parsed?.success ? Object.keys(parsed.data.dexes).filter((dex) => Object.keys(parsed.data.dexes[dex].caps).length > 0) : null;
}

/**
 * The limits pass: `perpDexLimits` for each DEX the caps copy lists with caps, one call each (3 credits through the
 * data indexer's relay, measured 2026-12-08 on two DEXes, flat whatever the number of markets, and Hyperliquid's own
 * answer shape; Hyperliquid at weight 20 when the relay fails or answers a shape that is not the recorded one). The DEX list is the caps loop's: with no caps copy yet the pass waits for the
 * next tick. A DEX that cannot be read keeps its previous entry (`mergeLimitsPass`); a pass that reads none fails, so
 * the last copy stands, and one that finds Hyperliquid's weight over 800 before reading any is deferred.
 */
export function limitsReader(
  provider: Pick<ProviderReads, 'perpDexLimits'> = HypeDexerInfoClient.getInstance(),
  hyperliquid: Pick<HyperliquidReads, 'perpDexLimits'> = HyperliquidReferenceClient.getInstance(),
  hasRoom: () => boolean = hyperliquidHasRoom,
  wantedDexes: () => Promise<string[] | null> = dexesWithCaps
): ReferenceLoopConfig<LimitsCopy>['read'] {
  return async (previous, now) => {
    const wanted = await wantedDexes();
    // The caps loop has not written yet (a cold start): the same wait as a weight that has no room.
    if (wanted === null) throw new ReferenceDeferred();
    const sources = new Set<ReferenceSource>();
    const read = sourcedRead(sources, hasRoom);
    const got: Record<string, DexLimits> = {};
    let deferred = false;
    let failure: unknown = null;
    for (const dex of wanted) {
      try {
        // The answer is checked inside each source, so a relay that answers another shape falls back on Hyperliquid.
        got[dex] = await read(
          'perpDexLimits',
          async () => parseDexLimitsWithSizeCap(await provider.perpDexLimits(dex)),
          async () => parseDexLimitsWithSizeCap(await hyperliquid.perpDexLimits(dex))
        );
      } catch (error) {
        if (error instanceof ReferenceDeferred) {
          deferred = true;
          break;
        }
        failure = error;
      }
    }
    if (wanted.length > 0 && Object.keys(got).length === 0) throw deferred ? new ReferenceDeferred() : failure instanceof Error ? failure : new Error('perpDexLimits read no DEX');
    return mergeLimitsPass(previous, { at: now, wanted, read: got, sources: [...sources] });
  };
}

/**
 * The categories pass: Hyperliquid's `perpCategories`, which the data
 * indexer's relay does not answer ("Unknown type", measured 2026-12-06). An
 * empty answer is not a list of categories: the last copy stands.
 */
export function categoriesReader(
  hyperliquid: Pick<HyperliquidReads, 'perpCategories'> = HyperliquidReferenceClient.getInstance(),
  hasRoom: () => boolean = hyperliquidHasRoom
): ReferenceLoopConfig<CategoriesCopy>['read'] {
  return async (_previous, now) => {
    if (!hasRoom()) throw new ReferenceDeferred();
    const categories = parseCategories(await hyperliquid.perpCategories());
    if (Object.keys(categories).length === 0) throw new Error('perpCategories answered no market');
    return { readAt: now, categories };
  };
}

/**
 * The loops of the Overview's reference data (caps every 10 minutes,
 * categories every hour) and of the Open interest tab's DEX ceilings (every
 * hour), registered with the client initializer (`startPolling` /
 * `stopPolling`). `PERPS_REFERENCE_ENABLED=false` switches the first two off:
 * no read, the rows then carry no cap and no category. The ceilings loop runs
 * only with that switch, the page's (`PERPS_OI_ENABLED`) and its own
 * (`PERPS_OI_LIMITS_ENABLED`), which is ON by default since the product owner asked for
 * the data (2026-12-14); with it false `GET /perps/oi` says `limits` are not read.
 */
export class PerpsReferenceService {
  private static instance: PerpsReferenceService;

  private readonly loops: Array<ReferenceLoop<CapsCopy> | ReferenceLoop<CategoriesCopy>>;
  private readonly limitsLoop: ReferenceLoop<LimitsCopy>;

  constructor(deps?: ReferenceLoopDeps) {
    this.loops = [
      new ReferenceLoop<CapsCopy>(
        {
          name: 'caps',
          redisKey: PERPS_CAPS_KEY,
          lockKey: PERPS_CAPS_LOCK,
          everyMs: PERPS_CAPS_EVERY_MS,
          redisTtlS: PERPS_CAPS_REDIS_TTL_S,
          parse: (raw) => {
            const parsed = capsCopySchema.safeParse(raw);
            return parsed.success ? parsed.data : null;
          },
          readAtOf: (copy) => copy.capsReadAt,
          read: capsReader(),
        },
        deps
      ),
      new ReferenceLoop<CategoriesCopy>(
        {
          name: 'categories',
          redisKey: PERPS_CATEGORIES_KEY,
          lockKey: PERPS_CATEGORIES_LOCK,
          everyMs: PERPS_CATEGORIES_EVERY_MS,
          redisTtlS: PERPS_CATEGORIES_REDIS_TTL_S,
          parse: (raw) => {
            const parsed = categoriesCopySchema.safeParse(raw);
            return parsed.success ? parsed.data : null;
          },
          readAtOf: (copy) => copy.readAt,
          read: categoriesReader(),
        },
        deps
      ),
    ];
    this.limitsLoop = new ReferenceLoop<LimitsCopy>(
      {
        name: 'limits',
        redisKey: PERPS_LIMITS_KEY,
        lockKey: PERPS_LIMITS_LOCK,
        everyMs: PERPS_LIMITS_EVERY_MS,
        redisTtlS: PERPS_LIMITS_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = limitsCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.limitsReadAt,
        read: limitsReader(),
      },
      deps
    );
  }

  public static getInstance(): PerpsReferenceService {
    if (!PerpsReferenceService.instance) PerpsReferenceService.instance = new PerpsReferenceService();
    return PerpsReferenceService.instance;
  }

  public startPolling(): void {
    if (!enabledUnlessFalseEnv('PERPS_REFERENCE_ENABLED')) {
      logDeduplicator.info('Perps reference read disabled (PERPS_REFERENCE_ENABLED=false)');
      return;
    }
    for (const loop of this.loops) loop.start();
    logDeduplicator.info('Perps reference read started', { everyS: REFERENCE_TICK_MS / 1000 });
    if (PerpsReferenceService.limitsEnabled()) this.limitsLoop.start();
    else logDeduplicator.info('Perps DEX limits read off (PERPS_OI_LIMITS_ENABLED=false or PERPS_OI_ENABLED=false)');
  }

  /**
   * The DEX ceilings are read for the Open interest tab unless the page's switch or the read's own is false. On by
   * default: the read costs 3 credits a call, 648 a day for the 9 DEXes (measured 2026-12-08), and the product owner
   * asked for the data on 2026-12-14.
   */
  public static limitsEnabled(): boolean {
    return enabledUnlessFalseEnv('PERPS_OI_ENABLED') && enabledUnlessFalseEnv('PERPS_OI_LIMITS_ENABLED');
  }

  public stopPolling(): void {
    for (const loop of this.loops) loop.stop();
    this.limitsLoop.stop();
  }
}
