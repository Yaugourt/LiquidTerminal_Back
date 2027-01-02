import { HypeDexerHip3Client } from '../../clients/hypedexer/rest/hip3/hip3.client';
import { HypeDexerInfoClient } from '../../clients/hypedexer/rest/info/info.client';
import { hyperliquidHasRoom } from '../../clients/hyperliquid/fast-poll';
import { HyperliquidReferenceClient } from '../../clients/hyperliquid/perp/perp.reference.client';
import {
  HIP3_AUCTION_BOUNDARY_EVERY_MS,
  HIP3_AUCTION_BOUNDARY_WINDOW_MS,
  HIP3_AUCTION_EVERY_MS,
  HIP3_AUCTION_HISTORY_CATCH_UP_MS,
  HIP3_AUCTION_HISTORY_LIMIT,
  HIP3_AUCTION_HISTORY_RETRY_MS,
  HIP3_AUCTION_KEY,
  HIP3_AUCTION_LOCK,
  HIP3_AUCTION_REDIS_TTL_S,
} from '../../constants/hip3';
import { auctionCopySchema, type AuctionCopy, type AuctionHistoryCopy, type AuctionState } from '../../contracts/hip3/auctions';
import { infoSourceEnv } from '../../utils/env';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { ReferenceLoop, REFERENCE_TICK_MS, relayFirstRead, type ReferenceLoopConfig, type ReferenceLoopDeps } from '../perps/perps.reference.service';
import { auctionSlotOf, buildAuctionHistory, checkAuctionFormula, historyDue, parseAuctionState } from './hip3.auction';
import { hip3AuctionHistoryEnabled, hip3Enabled } from './hip3.switches';

/**
 * What a pass reads: the auction state, and the data indexer's history of past slots. The state is Hyperliquid's
 * (`perpDeployAuctionStatus`, weight 20, one attempt, the weight meter counts it) and, when `relay` is present, the data
 * indexer's `/info` relay answers it first in the same shape for 3 credits and no Hyperliquid weight (measured 2026-12-08).
 * With no `relay` (`HIP3_AUCTION_SOURCE=hyperliquid`) the state is Hyperliquid's alone, as before the relay.
 */
export interface AuctionReads {
  state(): Promise<unknown>;
  /** The data indexer's `/info` relay's `perpDeployAuctionStatus`; read first when present. */
  relay?: { state(): Promise<unknown> };
  /** The data indexer's `/hip3/auctions/history`, billed 2 + ceil(rows / 10) credits by the rule (12 for 100 rows: computed, not measured). */
  history(limit: number): Promise<unknown>;
}

export const HIP3_AUCTION_SOURCE_ENV = 'HIP3_AUCTION_SOURCE';

const defaultReads = (): AuctionReads => {
  const relay = infoSourceEnv(HIP3_AUCTION_SOURCE_ENV) === 'relay';
  return {
    // With the relay wired, Hyperliquid is its fallback and is read once, never retried in the call (a retried 5xx would triple the weight in one minute).
    state: () => (relay ? HyperliquidReferenceClient.getInstance().perpDeployAuctionStatusOnce() : HyperliquidReferenceClient.getInstance().perpDeployAuctionStatus()),
    relay: relay ? { state: () => HypeDexerInfoClient.getInstance().perpDeployAuctionStatus() } : undefined,
    history: (limit) => HypeDexerHip3Client.getInstance().getAuctionsHistory({ limit }),
  };
};

/** What a pass leans on besides the two reads. Every one has a default; the tests give fakes. */
export interface AuctionReaderDeps {
  /** Whether Hyperliquid's weight has room (BK-L-28): asked only before a read that goes to Hyperliquid, never before a relay read; a pass that finds none is deferred, never forced. */
  hasRoom: () => boolean;
  historyEnabled: () => boolean;
  /** The clock read after Hyperliquid answers: the price is the rule's at that moment. */
  clock: () => number;
}

const defaultReaderDeps = (): AuctionReaderDeps => ({ hasRoom: hyperliquidHasRoom, historyEnabled: hip3AuctionHistoryEnabled, clock: Date.now });

/**
 * One pass of the loop. The state first, through the one relay-first read (the data indexer's relay, Hyperliquid when the
 * relay fails or answers a shape this version does not read; a state that fits neither fails the pass so the last copy
 * stands; a Hyperliquid read with no weight to spare is deferred), then the past slots from the data indexer, only when
 * `historyDue` says so (a new slot began, the safety interval passed, or the slot that just ended is not listed yet).
 * A failed history read keeps the previous history and is not tried again for ten minutes: it never fails the pass,
 * the current auction does not wait for the data indexer. With the history switch off nothing is asked of it.
 *
 * The moment the state is for: Hyperliquid's answer is for the moment it arrives (`clock()` after it). The relay's answer
 * carries no time and may be up to about a second older (measured 2026-12-08 on the books it relays), so it is dated at
 * the moment the request LEFT: the rule's price and the `formula_gap` guard then compare at the moment the figure is for
 * as far as the answer allows, the residual being under a second of the fall (0.0045 HYPE at a 1,000 start, a tenth of
 * the guard's 0.05).
 */
export function auctionReader(reads: AuctionReads = defaultReads(), deps: AuctionReaderDeps = defaultReaderDeps()): ReferenceLoopConfig<AuctionCopy>['read'] {
  const relayFirst = relayFirstRead(deps.hasRoom);
  let historyRetryAt = 0;
  let historyFailing = false;
  /** The slot whose odd state was logged: one line per slot, not one per pass. */
  let loggedSlot: number | null = null;

  const observe = (raw: unknown, state: AuctionState, readAt: number): void => {
    const slot = auctionSlotOf(state);
    const check = checkAuctionFormula(slot, state.currentGasHype, readAt);
    const ended = state.endGasHype !== null || readAt >= slot.endsAt;
    if ((!ended && !check.flagged) || loggedSlot === state.startTimeSeconds) return;
    loggedSlot = state.startTimeSeconds;
    // What Hyperliquid answers after a take or an expiry has never been recorded: this line is how it will be.
    logDeduplicator.warn('HIP-3 auction: the state is not the open slot the rule describes, raw answer kept for the record', {
      reason: ended ? 'slot over' : 'formula gap',
      readAt,
      gapHype: check.gapHype,
      raw: JSON.stringify(raw),
    });
  };

  const readHistory = async (previous: AuctionHistoryCopy | null, state: AuctionState, now: number): Promise<AuctionHistoryCopy | null> => {
    if (!deps.historyEnabled()) return null;
    if (!historyDue(previous, state.startTimeSeconds, now, HIP3_AUCTION_HISTORY_CATCH_UP_MS) || now < historyRetryAt) return previous;
    try {
      const answer = await reads.history(HIP3_AUCTION_HISTORY_LIMIT);
      const catchUps = previous && previous.forSlotStart === state.startTimeSeconds ? previous.catchUps + 1 : 0;
      const history = buildAuctionHistory(answer, deps.clock(), state.startTimeSeconds, catchUps);
      if (historyFailing) {
        historyFailing = false;
        logDeduplicator.info('HIP-3 auction: the past auctions are read again');
      }
      return history;
    } catch (error) {
      historyRetryAt = now + HIP3_AUCTION_HISTORY_RETRY_MS;
      if (!historyFailing) {
        historyFailing = true;
        logDeduplicator.warn('HIP-3 auction: the past auctions could not be read, the last ones are kept', { error: error instanceof Error ? error.message : String(error) });
      }
      return previous;
    }
  };

  /** The state of one source's answer, checked: a shape this version does not read is a failure of that source, so the other is asked. */
  const stateOf = (raw: unknown): AuctionState => {
    const state = parseAuctionState(raw);
    if (!state) throw new Error('perpDeployAuctionStatus answered a shape this version does not read');
    return state;
  };

  return async (previous) => {
    const relay = reads.relay;
    const { answer, source } = await relayFirst(
      'perpDeployAuctionStatus',
      relay
        ? async () => {
            const sentAt = deps.clock();
            const raw = await relay.state();
            return { raw, state: stateOf(raw), at: sentAt };
          }
        : null,
      async () => {
        const raw = await reads.state();
        return { raw, state: stateOf(raw), at: deps.clock() };
      }
    );
    const { raw, state, at: readAt } = answer;
    observe(raw, state, readAt);
    return { readAt, ...(source === 'hypedexer' ? { source } : {}), state, history: await readHistory(previous?.history ?? null, state, readAt) };
  };
}

/** True while the copy's slot has ended and no newer slot was read: the state is read at every look, for a few minutes. */
function atBoundary(copy: AuctionCopy, now: number): boolean {
  const endsAt = auctionSlotOf(copy.state).endsAt;
  return now >= endsAt && now < endsAt + HIP3_AUCTION_BOUNDARY_WINDOW_MS;
}

/**
 * The deploy auction loop (H-R5, H-R6): Hyperliquid's `perpDeployAuctionStatus` every 2 minutes (at every look for
 * 3 minutes after a slot ends, until a new one is read), the data indexer's history of past slots only when a new
 * slot began, plus a safety interval, kept as one copy in Redis (`hip3:auction:v1`, one writer across instances). The
 * routes read it through `Hip3AuctionReader`, never the sources. A `ReferenceLoop` of the Perpetuals reference data:
 * a failed pass keeps the last copy and is tried again after two minutes, a pass with no Hyperliquid weight to spare
 * waits for the next look. Started by the client initializer, and only while `HIP3_ENABLED` is not `false`: off, no
 * tick, no Redis read and no call.
 */
export class Hip3AuctionService {
  private static instance: Hip3AuctionService;

  private readonly loop: ReferenceLoop<AuctionCopy>;

  constructor(read: ReferenceLoopConfig<AuctionCopy>['read'] = auctionReader(), deps?: ReferenceLoopDeps) {
    this.loop = new ReferenceLoop<AuctionCopy>(
      {
        name: 'hip3 auction',
        redisKey: HIP3_AUCTION_KEY,
        lockKey: HIP3_AUCTION_LOCK,
        everyMs: HIP3_AUCTION_EVERY_MS,
        everyMsOf: (copy, now) => (atBoundary(copy, now) ? HIP3_AUCTION_BOUNDARY_EVERY_MS : HIP3_AUCTION_EVERY_MS),
        redisTtlS: HIP3_AUCTION_REDIS_TTL_S,
        parse: (raw) => {
          const parsed = auctionCopySchema.safeParse(raw);
          return parsed.success ? parsed.data : null;
        },
        readAtOf: (copy) => copy.readAt,
        read,
      },
      deps
    );
  }

  public static getInstance(): Hip3AuctionService {
    if (!Hip3AuctionService.instance) Hip3AuctionService.instance = new Hip3AuctionService();
    return Hip3AuctionService.instance;
  }

  public startPolling(): void {
    if (!hip3Enabled()) {
      logDeduplicator.info('HIP-3 auction read disabled (HIP3_ENABLED=false)');
      return;
    }
    this.loop.start();
    logDeduplicator.info('HIP-3 auction read started', {
      everyS: HIP3_AUCTION_EVERY_MS / 1000,
      tickS: REFERENCE_TICK_MS / 1000,
      history: hip3AuctionHistoryEnabled(),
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
