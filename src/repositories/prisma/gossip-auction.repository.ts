import { z } from 'zod';
import { prismaHistorical, prismaHistoricalPages } from '../../core/prisma.historical.service';
import { runBounded, type HourlyReader, type ReadLimits } from './bounded-read';

/** One gossip auction that is over. Times are epoch ms. */
export interface GossipAuctionRow {
  slot: number;
  startMs: number;
  /** HYPE burned; null when nobody bought it. */
  priceHype: number | null;
  readAt: number;
}

/** The auctions of one slot recorded on one UTC day. */
const slotDaySchema = z.object({
  day: z.string(),
  slot: z.number(),
  /** Auctions recorded, and among them those somebody bought. */
  read: z.number(),
  sold: z.number(),
  /** What those burned, HYPE. */
  hype: z.number(),
  /** The newest read among them, epoch ms. */
  readAt: z.number(),
});
export type GossipSlotDay = z.infer<typeof slotDaySchema>;

/** The table `gossip_auction`. */
export class GossipAuctionRepository {
  constructor(private readonly reads: HourlyReader = prismaHistoricalPages) {}

  /** An auction that is over does not change: one already there stays. @returns the rows written. */
  public async save(rows: GossipAuctionRow[]): Promise<number> {
    const data = rows.map(({ slot, startMs, priceHype, readAt }) => ({ slot, startAt: new Date(startMs), priceHype, readAt: new Date(readAt) }));
    return (await prismaHistorical.gossipAuction.createMany({ data, skipDuplicates: true })).count;
  }

  /** The auctions that started from `fromMs` to `toMs` (excluded), added up by UTC day and slot, oldest first. */
  public async readDays(fromMs: number, toMs: number, limits: ReadLimits = {}): Promise<GossipSlotDay[]> {
    const rows = await runBounded(
      this.reads,
      limits,
      (client) => client.$queryRaw`
        SELECT to_char(start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, slot::int AS slot, count(*)::int AS read, count(price_hype)::int AS sold,
               coalesce(sum(price_hype), 0)::float8 AS hype, (extract(epoch FROM max(read_at)) * 1000)::float8 AS "readAt"
        FROM gossip_auction
        WHERE start_at >= ${new Date(fromMs).toISOString()}::timestamptz AND start_at < ${new Date(toMs).toISOString()}::timestamptz
        GROUP BY 1, 2
        ORDER BY 1, 2`
    );
    return z.array(slotDaySchema).parse(rows);
  }

  public async deleteBefore(ms: number): Promise<number> {
    return (await prismaHistorical.gossipAuction.deleteMany({ where: { startAt: { lt: new Date(ms) } } })).count;
  }
}
