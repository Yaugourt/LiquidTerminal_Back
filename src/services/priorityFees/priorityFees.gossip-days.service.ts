import { GOSSIP_DAYS_MEMO_MS, GOSSIP_DAYS_RETRY_MS, GOSSIP_DAYS_TIMEOUT_MS } from '../../constants/priorityFees.gossip-days';
import { GossipAuctionRepository, type GossipSlotDay } from '../../repositories/prisma/gossip-auction.repository';
import { logDeduplicator } from '../../utils/logDeduplicator';
import { serializeFigures } from '../../utils/serializeFigures';
import { DAY_MS } from '../perps/perps.history';
import type { SerializedAnswer } from '../perps/perps.markets';
import { buildGossipDays, gossipDaysSpan } from './priorityFees.gossip-days';
import { gossipRecordEnabled, priorityFeesEnabled } from './priorityFees.switches';

export interface GossipDaysDeps {
  read: (fromMs: number, toMs: number) => Promise<GossipSlotDay[]>;
  /** The section. */
  enabled: () => boolean;
  /** The record of the auctions. */
  collecting: () => boolean;
  now: () => number;
}
const defaultDeps = (): GossipDaysDeps => {
  const repository = new GossipAuctionRepository();
  return { read: (from, to) => repository.readDays(from, to, { timeoutMs: GOSSIP_DAYS_TIMEOUT_MS }), enabled: priorityFeesEnabled, collecting: gossipRecordEnabled, now: Date.now };
};

/**
 * What the gossip auctions burned each closed UTC day, for `GET /priority-fees/gossip/daily`. Our own table, read once per 10
 * minutes per process whatever the number of visitors, and at the first question of a new day. Nothing is read upstream.
 */
export class PriorityFeesGossipDaysService {
  private static instance: PriorityFeesGossipDaysService;

  private held: { until: number; rows: GossipSlotDay[] | null } = { until: 0, rows: null };
  private reading: Promise<GossipSlotDay[] | null> | null = null;

  constructor(private readonly deps: GossipDaysDeps = defaultDeps()) {}

  public static getInstance(): PriorityFeesGossipDaysService {
    if (!PriorityFeesGossipDaysService.instance) PriorityFeesGossipDaysService.instance = new PriorityFeesGossipDaysService();
    return PriorityFeesGossipDaysService.instance;
  }

  /** One statement at a time; after a failure the days held stay, and the next try waits a minute. */
  private rows(now: number): Promise<GossipSlotDay[] | null> {
    if (now < this.held.until) return Promise.resolve(this.held.rows);
    this.reading ??= this.read(now).finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async read(now: number): Promise<GossipSlotDay[] | null> {
    const { from, to } = gossipDaysSpan(now);
    try {
      // Not past the end of the day: the day just over is then asked for.
      this.held = { until: Math.min(now + GOSSIP_DAYS_MEMO_MS, to + DAY_MS), rows: await this.deps.read(from, to) };
    } catch (error) {
      logDeduplicator.warn('Priority fees, gossip burn by day: the recorded auctions could not be read', { error: error instanceof Error ? error.message : String(error) });
      this.held = { until: now + GOSSIP_DAYS_RETRY_MS, rows: this.held.rows };
    }
    return this.held.rows;
  }

  /** Null when the section is off (a 503). */
  public async answer(): Promise<SerializedAnswer | null> {
    if (!this.deps.enabled()) return null;
    const now = this.deps.now();
    return serializeFigures('priority-fees-gossip-days', buildGossipDays({ rows: await this.rows(now), collecting: this.deps.collecting(), now }));
  }
}
