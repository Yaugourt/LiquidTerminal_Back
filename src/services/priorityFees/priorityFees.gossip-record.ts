import { z } from 'zod';
import { HyperliquidPriorityFeesClient } from '../../clients/hyperliquid/priorityFees/priorityFees.client';
import { HOURLY_RECORD_CLEAN_EVERY_MS, HOURLY_RECORD_KEEP_DAYS } from '../../constants/hourly-records';
import {
  GOSSIP_RECORD_AFTER_START_MS,
  GOSSIP_RECORD_LOCK,
  GOSSIP_RECORD_LOCK_TTL_S,
  GOSSIP_RECORD_QUIET_MS,
  GOSSIP_RECORD_TICK_MS,
  PRIORITY_FEES_GOSSIP_FLOOR,
  PRIORITY_FEES_GOSSIP_RESET,
} from '../../constants/priorityFees';
import { GossipAuctionRepository, type GossipAuctionRow } from '../../repositories/prisma/gossip-auction.repository';
import { withDistributedLock } from '../../utils/distributedLock';
import { startGuardedInterval } from '../../utils/guardedInterval';
import { hyperliquidWeight } from '../../utils/hyperliquid-weight-meter';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { WaitLog } from '../../utils/wait-log';
import { historyMinute } from '../hourly/history.minute';
import { DAY_MS } from '../hype/hype.days';
import { toWei } from './priorityFees.inputs';
import { gossipRecordEnabled } from './priorityFees.switches';

/**
 * `gossipPriorityAuctionStatus`: `[[winner of the auction before, per slot], [auction running, per slot]]`. The running price is
 * left out: it is null from the moment a slot is sold, which says nothing against the auction before.
 */
const statusSchema = z.tuple([
  z.array(z.string().nullable()),
  z.array(z.object({ startTimeSeconds: z.number().positive(), durationSeconds: z.number().positive(), startGas: z.coerce.number().positive() })).nonempty(),
]);

export interface GossipStatus {
  /** The auction before the one running, slot by slot. */
  over: GossipAuctionRow[];
  /** When the first of the running ones ends. */
  endsAt: number;
}

/**
 * By the rule of the page (`gossipCosts`): an auction starts at ten times the price the one before was won at, and names its
 * winner. No winner named: nobody bought it. A start under ten times the floor says nothing of a price: no row. Throws on an
 * answer that cannot be read. Pure.
 */
export function auctionsOver(answer: unknown, readAt: number): GossipStatus {
  const [winners, running] = statusSchema.parse(answer);
  const over = running.flatMap(({ startTimeSeconds, durationSeconds, startGas }, slot): GossipAuctionRow[] => {
    const row = { slot, startMs: (startTimeSeconds - durationSeconds) * 1_000, readAt };
    if (!winners[slot]) return [{ ...row, priceHype: null }];
    const priceHype = toWei(startGas / PRIORITY_FEES_GOSSIP_RESET);
    return priceHype >= PRIORITY_FEES_GOSSIP_FLOOR ? [{ ...row, priceHype }] : [];
  });
  return { over, endsAt: Math.min(...running.map(({ startTimeSeconds, durationSeconds }) => (startTimeSeconds + durationSeconds) * 1_000)) };
}

export interface GossipRecordDeps {
  status: () => Promise<unknown>;
  repository: Pick<GossipAuctionRepository, 'save' | 'deleteBefore'>;
  /** Whether the read may be sent now. */
  minute: () => Promise<boolean>;
  lock: typeof withDistributedLock;
  enabled: () => boolean;
  now: () => number;
}
const defaultDeps = (): GossipRecordDeps => ({
  status: () => HyperliquidPriorityFeesClient.getInstance().gossipStatusOnce(),
  repository: new GossipAuctionRepository(),
  minute: new WaitLog('Gossip auctions: a read waits for a place in the shared Hyperliquid minute', Date.now, GOSSIP_RECORD_QUIET_MS).over(() => historyMinute.take('gossip', hyperliquidWeight('gossipPriorityAuctionStatus'))),
  lock: withDistributedLock,
  enabled: gossipRecordEnabled,
  now: Date.now,
});

/**
 * Keeps what each gossip auction burned (`gossip_auction`): one free read an auction, 3 minutes, in a minute that has the place
 * for it (`history.minute.ts`). An auction whose next one was not read has no row. Once a day the rows over 400 days old are
 * deleted. Never throws.
 */
export class GossipAuctionRecorder {
  private static instance: GossipAuctionRecorder;

  private timer: NodeJS.Timeout | null = null;
  /** When the auction after the one just read has begun: nothing to read before. */
  private nextAt = 0;
  private cleanedAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: GossipRecordDeps = defaultDeps()) {}

  public static getInstance(): GossipAuctionRecorder {
    if (!GossipAuctionRecorder.instance) GossipAuctionRecorder.instance = new GossipAuctionRecorder();
    return GossipAuctionRecorder.instance;
  }

  public startPolling(): void {
    if (this.timer || !this.deps.enabled()) return;
    this.timer = startGuardedInterval('Gossip auctions', () => this.tick(), GOSSIP_RECORD_TICK_MS);
    this.timer.unref?.();
  }

  public stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look. @returns the rows written. */
  public async tick(): Promise<number> {
    if (this.deps.now() < this.nextAt) return 0;
    let written = 0;
    try {
      await this.deps.lock(GOSSIP_RECORD_LOCK, GOSSIP_RECORD_LOCK_TTL_S, async () => {
        if (!(await this.deps.minute())) return;
        const answer = await this.deps.status();
        const now = this.deps.now();
        const { over, endsAt } = auctionsOver(answer, now);
        if (over.length > 0) written = await this.deps.repository.save(over);
        this.nextAt = endsAt + GOSSIP_RECORD_AFTER_START_MS;
        if (now - this.cleanedAt < HOURLY_RECORD_CLEAN_EVERY_MS) return;
        await this.deps.repository.deleteBefore(now - HOURLY_RECORD_KEEP_DAYS * DAY_MS);
        this.cleanedAt = now;
      });
    } catch (error) {
      logDeduplicator.warn('Gossip auctions: a look failed, the next one tries again', { error: error instanceof Error ? error.message : String(error) });
    }
    return written;
  }
}
