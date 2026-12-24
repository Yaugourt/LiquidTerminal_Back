import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HypeDexerInfoClient } from '../../clients/hypedexer/rest/info/info.client';
import { HyperliquidReferenceClient } from '../../clients/hyperliquid/perp/perp.reference.client';
import {
  HIP3_REGISTRY_CALL_SPACING_MS,
  HIP3_REGISTRY_EVERY_MS,
  HIP3_REGISTRY_KEY,
  HIP3_REGISTRY_LOCK,
  HIP3_REGISTRY_MAX_CONSECUTIVE_FAILURES,
  HIP3_REGISTRY_PASS_MAX_MS,
  HIP3_REGISTRY_REDIS_TTL_S,
} from '../../constants/hip3';
import type { ReferenceSource } from '../../contracts/perps/reference';
import { registryCopySchema, type RegistryCopy, type RegistryDeployerEntry, type RegistryDexEntry } from '../../contracts/hip3/registry';
import { infoSourceEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { ReferenceDeferred, ReferenceLoop, REFERENCE_TICK_MS, relayFirstRead, type ReferenceLoopConfig, type ReferenceLoopDeps } from '../perps/perps.reference.service';
import { Hip3CapsReader } from './hip3.reference.reader';
import { isRetryPass, mergeRegistryPass, parseDelegatorSummary, parsePerpDexStatus, registryRetryAfterMs, registryTasks, registryWantedOf, type RegistryWanted } from './hip3.registry.copy';
import { hip3Enabled } from './hip3.switches';

/** The two calls of a pass, from one source. */
export interface RegistryCalls {
  perpDexStatus(dex: string): Promise<unknown>;
  delegatorSummary(user: string): Promise<unknown>;
}

/**
 * What a pass reads, one call each: Hyperliquid's (weight 20 each, one attempt, the weight meter counts them), and, when
 * present, the data indexer's `/info` relay, which answers the same two types in the same shape for 3 credits and no
 * Hyperliquid weight (measured 2026-12-08) and is read first. With no `relay` (`HIP3_REGISTRY_SOURCE=hyperliquid`) the
 * pass reads Hyperliquid alone, as it did before the relay.
 */
export interface RegistryReads extends RegistryCalls {
  relay?: RegistryCalls;
}

export const HIP3_REGISTRY_SOURCE_ENV = 'HIP3_REGISTRY_SOURCE';

const defaultReads = (): RegistryReads => ({
  perpDexStatus: (dex) => HyperliquidReferenceClient.getInstance().perpDexStatus(dex),
  delegatorSummary: (user) => HyperliquidReferenceClient.getInstance().delegatorSummary(user),
  relay: infoSourceEnv(HIP3_REGISTRY_SOURCE_ENV) === 'relay' ? HypeDexerInfoClient.getInstance() : undefined,
});

/** What a pass leans on besides the two reads. Every one has a default; the tests give fakes. */
export interface RegistryReaderDeps {
  /** Whether Hyperliquid's weight has room (BK-L-28): asked before every call that goes to Hyperliquid (never before a relay call, which spends no weight), a call that finds none is not made, never forced. */
  hasRoom: () => boolean;
  /** The DEX and deployers to read (the caps copy's), or null while there is no caps copy yet. */
  wanted: () => Promise<RegistryWanted | null>;
  /** The clock read after each answer: the entry's own read time. */
  now: () => number;
  /** Waits between two calls. */
  sleep: (ms: number) => Promise<void>;
}

const defaultReaderDeps = (): RegistryReaderDeps => ({
  hasRoom: hyperliquidHasRoom,
  wanted: async () => registryWantedOf(await Hip3CapsReader.getInstance().get()),
  now: Date.now,
  // Unreferenced, so that a pass waiting between two calls never keeps a stopping process alive.
  sleep: (ms) => new Promise((resolve) => void setTimeout(resolve, ms).unref()),
});

/** The `source` of an entry: written only for the relay, since an entry with none is Hyperliquid's own answer. */
const sourceField = (source: ReferenceSource): { source?: ReferenceSource } => (source === 'hypedexer' ? { source } : {});

/**
 * One pass of the loop: the due `perpDexStatus` of each DEX and `delegatorSummary` of each distinct deployer, one call
 * at a time, `HIP3_REGISTRY_CALL_SPACING_MS` (a minute) apart so that no minute holds more than one of them (the pass of 19
 * calls lasts about 19 minutes), the oldest entry first, for at most `HIP3_REGISTRY_PASS_MAX_MS`.
 * Each call goes to the data indexer's relay first and to Hyperliquid only when the relay fails (or answers a shape the
 * parser refuses), through the one relay-first read (`relayFirstRead`); the entry says which one answered (`source`).
 * Before each Hyperliquid call the weight gate is asked, right after the wait, never before a relay call: a pass that
 * finds no room before its first call is deferred (the loop looks again in a minute); one that finds none later stops
 * there and writes what it read, the rest keeps its older entries with their own dates. A call that fails on both
 * sources, or whose answer is not the recorded shape, leaves its entry as it was; two in a row end the pass (the
 * degraded mode with the relay down is exactly the pre-relay load: one Hyperliquid call a minute, 20 weight, one attempt).
 * A pass that read nothing and met a failure throws, so the whole last copy stands and the loop logs it once.
 */
export function registryReader(reads: RegistryReads = defaultReads(), deps: RegistryReaderDeps = defaultReaderDeps()): ReferenceLoopConfig<RegistryCopy>['read'] {
  let failing = false;
  const relayFirst = relayFirstRead(deps.hasRoom);

  return async (previous, startedAt) => {
    const wanted = await deps.wanted();
    // The caps loop has not written yet (a cold start): the same wait as a weight that has no room.
    if (wanted === null) throw new ReferenceDeferred();
    const tasks = registryTasks(previous, wanted, startedAt);
    const relay = reads.relay;

    const dexes: Record<string, RegistryDexEntry> = {};
    const deployers: Record<string, RegistryDeployerEntry> = {};
    let read = 0;
    let failedInARow = 0;
    let firstFailure: unknown = null;
    let gated = false;

    for (const task of tasks) {
      if (failedInARow >= HIP3_REGISTRY_MAX_CONSECUTIVE_FAILURES) break;
      // A pass never runs into the next hourly one: what it did not reach is read by the retry.
      if (deps.now() - startedAt >= HIP3_REGISTRY_PASS_MAX_MS) break;
      if (read + failedInARow > 0) await deps.sleep(HIP3_REGISTRY_CALL_SPACING_MS);
      try {
        // The gate is asked inside the read, after the wait and right before a Hyperliquid call: the minute may have filled up while the pass was waiting.
        if (task.kind === 'dex') {
          const { answer, source } = await relayFirst(
            'perpDexStatus',
            relay ? async () => parsePerpDexStatus(await relay.perpDexStatus(task.key)) : null,
            async () => parsePerpDexStatus(await reads.perpDexStatus(task.key))
          );
          dexes[task.key] = { readAt: deps.now(), ...sourceField(source), ...answer };
        } else {
          const { answer, source } = await relayFirst(
            'delegatorSummary',
            relay ? async () => parseDelegatorSummary(await relay.delegatorSummary(task.key)) : null,
            async () => parseDelegatorSummary(await reads.delegatorSummary(task.key))
          );
          deployers[task.key] = { readAt: deps.now(), ...sourceField(source), ...answer };
        }
        read += 1;
        failedInARow = 0;
      } catch (error) {
        if (error instanceof ReferenceDeferred) {
          gated = true;
          break;
        }
        failedInARow += 1;
        firstFailure ??= error;
      }
    }

    const unread = tasks.length - read;
    if (tasks.length > 0 && read === 0) throw gated ? new ReferenceDeferred() : firstFailure instanceof Error ? firstFailure : new Error('the registry read no entry');
    if (firstFailure !== null && !failing) {
      failing = true;
      logDeduplicator.warn('HIP-3 registry: a call failed, the entry keeps its last value and its own read time', {
        error: firstFailure instanceof Error ? firstFailure.message : String(firstFailure),
        unread,
      });
    } else if (firstFailure === null && unread === 0 && failing) {
      failing = false;
      logDeduplicator.info('HIP-3 registry: every entry is read again');
    }
    // A retry belongs to the cycle it completes: the copy keeps that cycle's start, so the next hourly pass is not pushed back.
    const at = previous !== null && isRetryPass(previous, startedAt) ? previous.readAt : startedAt;
    return mergeRegistryPass(previous, wanted, { at, dexes, deployers, unread });
  };
}

/**
 * The DEX registry loop (H-R2, H-R3, BK-P-57): every hour `perpDexStatus` for each DEX and `delegatorSummary` for each
 * distinct deployer (19 calls on 2026-12-07), read through the data indexer's `/info` relay first (3 credits a call, no
 * Hyperliquid weight) and from Hyperliquid (20 weight each) only when the relay fails, kept as one copy in Redis
 * (`hip3:registry:v1`, one writer across instances) with a read time on every entry. The routes read it through
 * `Hip3ReferenceReader`, never Hyperliquid. A `ReferenceLoop` of the Perpetuals reference data: a pass that read
 * nothing keeps the last copy and is tried again after two minutes, a copy with an unread entry is completed after ten
 * minutes (only the entries that are due), and the weight gate defers, never forces. Started by the client
 * initializer, and only while `HIP3_ENABLED` is not `false`: off, no tick, no Redis read and no call.
 */
export class Hip3RegistryService {
  private static instance: Hip3RegistryService;

  private readonly loop: ReferenceLoop<RegistryCopy>;

  constructor(read: ReferenceLoopConfig<RegistryCopy>['read'] = registryReader(), deps?: ReferenceLoopDeps) {
    this.loop = new ReferenceLoop<RegistryCopy>(
      {
        name: 'hip3 registry',
        redisKey: HIP3_REGISTRY_KEY,
        lockKey: HIP3_REGISTRY_LOCK,
        everyMs: HIP3_REGISTRY_EVERY_MS,
        everyMsOf: (copy) => (copy.complete ? HIP3_REGISTRY_EVERY_MS : registryRetryAfterMs(copy)),
        redisTtlS: HIP3_REGISTRY_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = registryCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.readAt,
        read,
      },
      deps
    );
  }

  public static getInstance(): Hip3RegistryService {
    if (!Hip3RegistryService.instance) Hip3RegistryService.instance = new Hip3RegistryService();
    return Hip3RegistryService.instance;
  }

  public startPolling(): void {
    if (!hip3Enabled()) {
      logDeduplicator.info('HIP-3 registry read disabled (HIP3_ENABLED=false)');
      return;
    }
    this.loop.start();
    logDeduplicator.info('HIP-3 registry read started', {
      everyS: HIP3_REGISTRY_EVERY_MS / 1000,
      tickS: REFERENCE_TICK_MS / 1000,
      callSpacingS: HIP3_REGISTRY_CALL_SPACING_MS / 1000,
    });
  }

  public stopPolling(): void {
    this.loop.stop();
  }

  /** The look the timer takes every minute at whether a pass is due: public for the tests, never throws. */
  public tick(): Promise<void> {
    return this.loop.tick();
  }
}
