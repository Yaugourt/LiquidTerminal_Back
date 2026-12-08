import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidOutcomeClient } from '../../clients/hyperliquid/outcome/outcome.client';
import { HIP4_MARKETS_EVERY_MS, HIP4_MARKETS_KEY, HIP4_MARKETS_LOCK, HIP4_MARKETS_REDIS_TTL_S, HIP4_TEMPLATES_EVERY_MS, HIP4_TEMPLATES_RETRY_MS } from '../../constants/hip4';
import { hip4MarketsCopySchema, type Hip4MarketsCopy } from '../../contracts/hip4/markets';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { ReferenceDeferred, ReferenceLoop, REFERENCE_TICK_MS, type ReferenceLoopConfig, type ReferenceLoopDeps } from '../perps/perps.reference.service';
import { parseOutcomeMeta, parseOutcomeTemplates } from './hip4.markets';
import { hip4MarketsEnabled } from './hip4.switches';

/** The two reads of a pass. */
export interface MarketsReads {
  outcomeMeta(): Promise<unknown>;
  outcomeTemplates(): Promise<unknown>;
}

const defaultReads = (): MarketsReads => HyperliquidOutcomeClient.getInstance();

/**
 * One pass of the loop. `outcomeMeta` every pass (weight 20), the template registry only when the copy has none or its
 * is an hour old (weight 20, so 20.33 a minute on average for the two). Both are Hyperliquid's own reads, which the data
 * indexer's relay does not answer, so each waits while the minute's weight is over the 800 gate (BK-L-28): a pass that
 * finds no room is deferred, never forced, and the registry is simply left for a later pass. A list that is not a market
 * list fails the pass, so the last copy stands; a registry read that fails keeps the previous registry (or none) and is
 * not tried again for two minutes, so Hyperliquid being down costs one call of weight 20 every two minutes at most.
 * The copy is dated at the start of the pass: the list is for that moment.
 */
export function marketsReader(reads: MarketsReads = defaultReads(), hasRoom: () => boolean = hyperliquidHasRoom): ReferenceLoopConfig<Hip4MarketsCopy>['read'] {
  let templatesRetryAt = 0;

  return async (previous, now) => {
    if (!hasRoom()) throw new ReferenceDeferred();
    const list = parseOutcomeMeta(await reads.outcomeMeta());

    let templates = previous?.templates ?? null;
    const due = templates === null || now - templates.readAt >= HIP4_TEMPLATES_EVERY_MS;
    if (due && now >= templatesRetryAt && hasRoom()) {
      try {
        templates = { readAt: now, rows: parseOutcomeTemplates(await reads.outcomeTemplates()) };
      } catch (error) {
        templatesRetryAt = now + HIP4_TEMPLATES_RETRY_MS;
        logDeduplicator.warn('HIP-4 markets: the template registry could not be read, the last one is kept', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { readAt: now, source: 'hyperliquid', ...list, templates };
  };
}

/**
 * The HIP-4 market list loop (BK-P-64): Hyperliquid's `outcomeMeta` once a minute and `outcomeTemplates` once an hour,
 * kept as one copy in Redis (`hip4:markets:v1`, one writer across instances). The routes read it through
 * `Hip4MarketsReader`, never Hyperliquid. A `ReferenceLoop` of the Perpetuals reference data: a failed pass keeps the
 * last copy and is tried again after two minutes, a pass with no Hyperliquid weight to spare waits for the next look.
 * Started by the client initializer, and only while neither `HIP4_ENABLED` nor `HIP4_MARKETS_ENABLED` is `false`: off,
 * no tick, no Redis read and no call.
 */
export class Hip4MarketsService {
  private static instance: Hip4MarketsService;

  private readonly loop: ReferenceLoop<Hip4MarketsCopy>;

  constructor(read: ReferenceLoopConfig<Hip4MarketsCopy>['read'] = marketsReader(), deps?: ReferenceLoopDeps) {
    this.loop = new ReferenceLoop<Hip4MarketsCopy>(
      {
        name: 'hip4 markets',
        redisKey: HIP4_MARKETS_KEY,
        lockKey: HIP4_MARKETS_LOCK,
        everyMs: HIP4_MARKETS_EVERY_MS,
        redisTtlS: HIP4_MARKETS_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = hip4MarketsCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.readAt,
        read,
      },
      deps
    );
  }

  public static getInstance(): Hip4MarketsService {
    if (!Hip4MarketsService.instance) Hip4MarketsService.instance = new Hip4MarketsService();
    return Hip4MarketsService.instance;
  }

  public startPolling(): void {
    if (!hip4MarketsEnabled()) {
      logDeduplicator.info('HIP-4 markets read disabled (HIP4_ENABLED or HIP4_MARKETS_ENABLED is false)');
      return;
    }
    this.loop.start();
    logDeduplicator.info('HIP-4 markets read started', { everyS: HIP4_MARKETS_EVERY_MS / 1000, tickS: REFERENCE_TICK_MS / 1000 });
  }

  public stopPolling(): void {
    this.loop.stop();
  }

  /** The look the timer takes every minute at whether a pass is due: public for the tests, never throws. */
  public tick(): Promise<void> {
    return this.loop.tick();
  }
}
